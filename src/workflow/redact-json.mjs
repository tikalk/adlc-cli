// Redaction of JSON run files before they are pushed (adlc-workspace#373). The text redactor
// masks an auth header to the end of the line, which inside JSON can swallow the closing
// quote and every key after it. Here each string is parsed, redacted and serialized again on
// its own, so a document that parsed before still parses after. All other bytes stay as they
// were written: numbers, key order, duplicate keys and whitespace.

import { AUTH_HEADER, redactSecrets, redactUrlUserinfo, tokenRedactor } from "./redact.mjs";

/** Redacts a .json document; one that does not parse gets the text redaction. */
export function redactJson(text, env = process.env) {
  const redactTokens = tokenRedactor(env);
  // Last pass: a secret env value that spans several JSON values. Hiding it wins over valid JSON.
  return redactTokens(redactDocument(text, redactTokens) ?? redactSecrets(text, env));
}

/** Redacts .jsonl line by line; neighbouring lines that do not parse are redacted as one text. */
export function redactJsonl(text, env = process.env) {
  const redactTokens = tokenRedactor(env);
  const out = [];
  let unparsed = [];
  const flush = () => {
    if (unparsed.length) out.push(redactSecrets(unparsed.join("\n"), env));
    unparsed = [];
  };
  for (const line of text.split("\n")) {
    const redacted = redactDocument(line, redactTokens);
    if (redacted === null) {
      unparsed.push(line);
    } else {
      flush();
      out.push(redacted);
    }
  }
  flush();
  return redactTokens(out.join("\n"));
}

/** The document with its strings, keys and numbers redacted; null when it is not JSON. */
function redactDocument(text, redactTokens) {
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  // The text is valid JSON, so splitting it into strings, punctuation and the rest is exact.
  let out = "";
  const open = []; // one entry per open container; for an object: its keys so far
  let isKey = false;
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (c === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const literal = text.slice(i, end + 1);
      const value = JSON.parse(literal);
      const redacted = redactString(value, redactTokens);
      const changed = redacted !== value;
      const name = isKey ? distinctKey(open[open.length - 1], redacted, changed) : redacted;
      out += name === value ? literal : JSON.stringify(name);
      isKey = false;
      i = end + 1;
    } else if (/[-0-9]/.test(c)) {
      const number = /[-+.0-9eE]+/y;
      number.lastIndex = i;
      const [literal] = number.exec(text);
      out += redactTokens(literal) === literal ? literal : '"***"';
      i += literal.length;
    } else {
      if (c === "{" || c === "[") open.push(c === "{" ? new Map() : null);
      if (c === "}" || c === "]") open.pop();
      if (c === "{" || (c === "," && open[open.length - 1])) isKey = true;
      if (c === "}") isKey = false;
      out += c;
      i += 1;
    }
  }
  return out;
}

/** Two keys that become equal by redaction both stay, under distinct names. */
function distinctKey(keys, key, changed) {
  let name = key;
  for (let n = 2; keys.has(name) && (changed || keys.get(name)); n += 1) name = `${key} (${n})`;
  keys.set(name, changed || name !== key);
  return name;
}

function redactString(value, redactTokens) {
  // JSON held in a string follows the same rule, so the inner document stays valid too.
  if (/^\s*["{[]/.test(value)) {
    const inner = redactDocument(value, redactTokens);
    if (inner !== null) return inner;
  }
  return redactHeaders(redactTokens(redactUrlUserinfo(value)));
}

/** Masks auth header values; the text after one is kept only when the value's end is certain. */
function redactHeaders(value) {
  let out = "";
  let pos = 0;
  for (const m of value.matchAll(AUTH_HEADER)) {
    if (m.index < pos) continue; // inside a value that is already masked
    const start = m.index + m[0].length;
    out += `${value.slice(pos, start)}***`;
    const end = valueEnd(value, m.index, start);
    if (end === null) return out;
    pos = end;
  }
  return out + value.slice(pos);
}

/** Where a header value certainly ends; null when it is not certain. */
function valueEnd(text, header, start) {
  // Quoted as a whole, as in `-H "PRIVATE-TOKEN: x"`: it ends at the same quote, if the
  // quoted word ends there and stays on one line.
  let q = header - 1;
  if (/["'`]/.test(text[q] ?? "")) {
    const depth = backslashesBefore(text, q);
    let end = start;
    while (end < text.length && !(text[end] === text[q] && backslashesBefore(text, end) === depth)) {
      if (text[end] === "\n") return null;
      end += 1;
    }
    if (end === text.length || !/^(?:[\s,;)\]}|&]|\\|$)/.test(text.slice(end + 1, end + 2))) return null;
    // A backslash after the quote may only open an escaped quote of the outer level or a line end.
    if (text[end + 1] === "\\" && !/^\\+["'`\n]/.test(text.slice(end + 1, end + 12))) return null;
    // `realm="` opens the value of a parameter, it does not close the header.
    if (/(?:^|[\s,])[a-z_-]{1,20}=\\*$/i.test(text.slice(start, end))) return null;
    return end - depth;
  }
  // One bare word, followed by the end, an empty line or the next header.
  const word = /[^\s"'`\\,;]+[ \t]*(?=$|\r?\n(?:[ \t]*(?:\r?\n|$)|[A-Za-z][A-Za-z0-9-]*:[ \t]))/y;
  word.lastIndex = start;
  return word.test(text) ? word.lastIndex : null;
}

function backslashesBefore(text, index) {
  let n = 0;
  while (text[index - n - 1] === "\\") n += 1;
  return n;
}

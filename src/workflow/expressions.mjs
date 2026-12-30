// Sandboxed expression evaluator for factory workflow templates.
// Zero-dependency recursive-descent parser implementing the upstream spec-kit
// workflow expression language (baseline adbd62a + fixes through 3a826c99:
// #3893, #4416, #4417, #4766, #4801, #4923, #5203, #5310, #5624, #5629, #5637).
// Templates cannot perform file I/O, import modules, or run arbitrary code —
// the evaluator only walks the namespace (own properties only) and applies a
// fixed set of filters.

const ZERO_ARG_FILTERS = new Set(["from_json", "upper", "lower", "length", "to_json"]);
const ONE_ARG_FILTERS = new Set(["default", "join", "map", "contains", "split"]);
const REGISTERED_FILTERS = [...ZERO_ARG_FILTERS, ...ONE_ARG_FILTERS];
const FILTER_USAGE =
  "expected one of default or default('x'), join('sep'), map('attr'), contains('s'), " +
  "split('sep'), from_json, upper, lower, length, or to_json";

// ── Filters ─────────────────────────────────────────────────────────────

function typeNameForError(value) {
  if (value === null || value === undefined) return "NoneType";
  if (Array.isArray(value)) return "list";
  const t = typeof value;
  if (t === "object") return "dict";
  if (t === "boolean") return "bool";
  if (t === "number") return Number.isInteger(value) ? "int" : "float";
  return t;
}

function filterDefault(value, defaultValue = "") {
  if (value === null || value === undefined || value === "") return defaultValue;
  return value;
}

function filterJoin(value, separator = ", ") {
  if (typeof separator !== "string") {
    throw new Error(`join: expected a string separator, got ${typeNameForError(separator)}`);
  }
  if (Array.isArray(value)) return value.map((v) => String(v)).join(separator);
  return String(value);
}

function filterMap(value, attr) {
  if (typeof attr !== "string") {
    throw new Error(`map: expected a string attribute name, got ${typeNameForError(attr)}`);
  }
  if (Array.isArray(value)) {
    const result = [];
    for (const item of value) {
      if (item !== null && typeof item === "object" && !Array.isArray(item)) {
        const parts = attr.split(".");
        let v = item;
        for (const part of parts) {
          if (v !== null && typeof v === "object" && !Array.isArray(v)) {
            v = Object.hasOwn(v, part) ? v[part] : undefined;
          } else {
            v = null;
            break;
          }
          if (v === undefined) v = null;
        }
        result.push(v);
      } else {
        result.push(item);
      }
    }
    return result;
  }
  return [];
}

function filterContains(value, substring) {
  if (typeof value === "string") {
    if (typeof substring !== "string") {
      throw new Error(
        `contains: expected a string argument when the value is a string, got ${typeNameForError(substring)}`,
      );
    }
    return value.includes(substring);
  }
  if (Array.isArray(value)) return value.includes(substring);
  return false;
}

function filterFromJson(value) {
  if (typeof value !== "string") {
    throw new Error(`from_json: expected a JSON string, got ${typeNameForError(value)}`);
  }
  try {
    return JSON.parse(value);
  } catch (exc) {
    throw new Error(`from_json: invalid JSON: ${exc.message}`);
  }
}

function filterUpper(value) {
  if (typeof value !== "string") {
    throw new Error(`upper: expected a string, got ${typeNameForError(value)}`);
  }
  return value.toUpperCase();
}

function filterLower(value) {
  if (typeof value !== "string") {
    throw new Error(`lower: expected a string, got ${typeNameForError(value)}`);
  }
  return value.toLowerCase();
}

function filterSplit(value, separator) {
  if (typeof value !== "string") {
    throw new Error(`split: expected a string value, got ${typeNameForError(value)}`);
  }
  if (typeof separator !== "string") {
    throw new Error(`split: expected a string separator, got ${typeNameForError(separator)}`);
  }
  if (separator === "") {
    throw new Error("split: separator must not be empty");
  }
  return value.split(separator);
}

function filterLength(value) {
  if (typeof value === "string" || Array.isArray(value)) {
    return value.length;
  }
  throw new Error(`length: expected a list or string, got ${typeNameForError(value)}`);
}

// Escape lone UTF-16 surrogates (U+D800..U+DFFF) so output is always valid
// UTF-8 while valid surrogate pairs (emoji) and non-ASCII text stay readable
// (upstream #5637).
function escapeLoneSurrogates(str) {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += str[i] + str[i + 1];
        i++;
      } else {
        out += `\\u${code.toString(16).padStart(4, "0")}`;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += str[i];
    }
  }
  return out;
}

function canonicalizeForJson(value, seen = new Set()) {
  if (value === null || value === undefined) return null;
  const t = typeof value;
  if (t === "boolean" || t === "string") return value;
  if (t === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`to_json: non-finite number ${String(value)} is not valid JSON`);
    }
    return value;
  }
  if (t !== "object") {
    throw new Error(`to_json: value of type ${typeNameForError(value)} is not JSON-serializable`);
  }
  if (seen.has(value)) {
    throw new Error("to_json: circular reference is not JSON-serializable");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalizeForJson(item, seen));
    }
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      Object.defineProperty(sorted, key, {
        value: canonicalizeForJson(value[key], seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

function filterToJson(value) {
  const normalized = canonicalizeForJson(value);
  return escapeLoneSurrogates(JSON.stringify(normalized));
}

function applyFilterValue(name, value, hasArg, argValue, rawFilter) {
  if (ZERO_ARG_FILTERS.has(name)) {
    if (hasArg) {
      throw new Error(`${name}: expected '| ${name}' with no arguments or trailing tokens, got '| ${rawFilter}'`);
    }
    if (name === "from_json") return filterFromJson(value);
    if (name === "upper") return filterUpper(value);
    if (name === "lower") return filterLower(value);
    if (name === "length") return filterLength(value);
    if (name === "to_json") return filterToJson(value);
  }
  if (name === "default") return hasArg ? filterDefault(value, argValue) : filterDefault(value);
  if (ONE_ARG_FILTERS.has(name)) {
    if (!hasArg) {
      throw new Error(`filter '${name}' used in an unsupported form (got '| ${rawFilter}'): ${FILTER_USAGE}`);
    }
    if (name === "join") return filterJoin(value, argValue);
    if (name === "map") return filterMap(value, argValue);
    if (name === "contains") return filterContains(value, argValue);
    if (name === "split") return filterSplit(value, argValue);
  }
  throw new Error(`unknown filter '${name}': ${FILTER_USAGE} (got '| ${rawFilter}')`);
}

// ── Operators & namespace helpers ───────────────────────────────────────

const INT_STR_RE = /^[+-]?\d+$/;
const INT_ZERO_FRAC_RE = /^([+-]?\d+)\.0*$/;
const FLOAT_STR_RE = /^[+-]?(?:(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?|\d+[eE][+-]?\d+)$/;
const EXACT_DECIMAL_RE = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function parseExactInteger(value) {
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (INT_STR_RE.test(trimmed)) return BigInt(trimmed);
    const zeroFrac = INT_ZERO_FRAC_RE.exec(trimmed);
    if (zeroFrac) return BigInt(zeroFrac[1]);
  }
  return null;
}

function parseExactDecimal(value) {
  let text;
  if (typeof value === "string") {
    text = value;
  } else if (typeof value === "number" && Number.isFinite(value)) {
    text = String(value);
  } else {
    return null;
  }
  const trimmed = text.trim();
  if (!INT_STR_RE.test(trimmed) && !FLOAT_STR_RE.test(trimmed)) return null;
  const match = EXACT_DECIMAL_RE.exec(trimmed);
  if (!match) return null;
  const signChar = match[1];
  const intPart = match[2] ?? "";
  const fracPart = match[3] ?? match[4] ?? "";
  const expPart = match[5] ?? "0";
  const rawDigits = intPart + fracPart;
  const firstNonZero = rawDigits.search(/[1-9]/);
  if (firstNonZero === -1) return { sign: 0, digits: "", exp: 0n };
  let lastNonZero = rawDigits.length - 1;
  while (rawDigits[lastNonZero] === "0") lastNonZero--;
  const digits = rawDigits.slice(firstNonZero, lastNonZero + 1);
  const exp = BigInt(expPart) - BigInt(fracPart.length) + BigInt(rawDigits.length - 1 - lastNonZero);
  return { sign: signChar === "-" ? -1 : 1, digits, exp };
}

function compareExactDecimal(a, b) {
  if (a.sign !== b.sign) return a.sign < b.sign ? -1 : 1;
  if (a.sign === 0) return 0;
  const magA = a.exp + BigInt(a.digits.length);
  const magB = b.exp + BigInt(b.digits.length);
  let cmp = 0;
  if (magA !== magB) {
    cmp = magA < magB ? -1 : 1;
  } else if (a.digits !== b.digits) {
    cmp = a.digits < b.digits ? -1 : 1;
  }
  return a.sign < 0 ? -cmp : cmp;
}

function coerceNumber(value) {
  // Never coerce booleans to numbers (upstream #5629).
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (INT_STR_RE.test(trimmed)) {
      const big = BigInt(trimmed);
      if (big < MIN_SAFE_BIGINT || big > MAX_SAFE_BIGINT) return value;
      return Number(big);
    }
    const zeroFrac = INT_ZERO_FRAC_RE.exec(trimmed);
    if (zeroFrac) {
      const big = BigInt(zeroFrac[1]);
      if (big < MIN_SAFE_BIGINT || big > MAX_SAFE_BIGINT) return value;
      return Number(big);
    }
    if (FLOAT_STR_RE.test(trimmed)) {
      const parsed = parseFloat(trimmed);
      return Number.isFinite(parsed) ? parsed : value;
    }
  }
  return value;
}

function coerceNumericPair(left, right) {
  if (typeof left === "boolean" || typeof right === "boolean") return [left, right];
  // Compare integer pairs via BigInt so >53-bit ID strings never collide.
  const il = parseExactInteger(left);
  const ir = parseExactInteger(right);
  if (il !== null && ir !== null) return [il, ir];
  const cl = coerceNumber(left);
  const cr = coerceNumber(right);
  if (typeof cl === "number" && typeof cr === "number") return [cl, cr];
  return [left, right];
}

// Both-sides-numeric equality matching ordering operators (#5310), while
// refusing numeric-string vs boolean coercion (#5629).
function safeEquals(a, b) {
  if (typeof a === "boolean" || typeof b === "boolean") return a === b;
  if (typeof a === "string" || typeof b === "string") {
    const da = parseExactDecimal(a);
    const db = parseExactDecimal(b);
    if (da !== null && db !== null) return compareExactDecimal(da, db) === 0;
  }
  const [l, r] = coerceNumericPair(a, b);
  if (typeof l === "number" && typeof r === "number") return l === r;
  if (Array.isArray(l) && Array.isArray(r)) {
    return l.length === r.length && l.every((v, i) => safeEquals(v, r[i]));
  }
  if (l !== null && typeof l === "object" && r !== null && typeof r === "object" &&
      !Array.isArray(l) && !Array.isArray(r)) {
    const ka = Object.keys(l);
    const kb = Object.keys(r);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(r, k) && safeEquals(l[k], r[k]));
  }
  return l === r;
}

function safeMembership(left, right, negate) {
  let contained;
  try {
    if (typeof right === "string" && typeof left === "string") contained = right.includes(left);
    else if (Array.isArray(right)) contained = right.some((v) => safeEquals(v, left));
    else contained = false;
  } catch {
    contained = false;
  }
  return negate ? !contained : contained;
}

function safeCompare(left, right, op) {
  if (typeof left === "boolean" || typeof right === "boolean") return false;
  if (typeof left === "string" || typeof right === "string") {
    const dl = parseExactDecimal(left);
    const dr = parseExactDecimal(right);
    if (dl !== null && dr !== null) {
      const cmp = compareExactDecimal(dl, dr);
      if (op === ">") return cmp > 0;
      if (op === "<") return cmp < 0;
      if (op === ">=") return cmp >= 0;
      if (op === "<=") return cmp <= 0;
    }
  }
  const [l, r] = coerceNumericPair(left, right);
  try {
    if (typeof l !== typeof r) return false;
    if (op === ">") return l > r;
    if (op === "<") return l < r;
    if (op === ">=") return l >= r;
    if (op === "<=") return l <= r;
  } catch {
    return false;
  }
  return false;
}

function applyCompOp(op, left, right) {
  if (op === "==") return safeEquals(left, right);
  if (op === "!=") return !safeEquals(left, right);
  if (op === ">") return safeCompare(left, right, ">");
  if (op === "<") return safeCompare(left, right, "<");
  if (op === ">=") return safeCompare(left, right, ">=");
  if (op === "<=") return safeCompare(left, right, "<=");
  if (op === "in") return safeMembership(left, right, false);
  if (op === "not in") return safeMembership(left, right, true);
  throw new Error(`Unknown comparison operator '${op}'`);
}

function resolveIndex(arr, idx) {
  if (!Array.isArray(arr)) return null;
  const pos = idx < 0 ? arr.length + idx : idx;
  return 0 <= pos && pos < arr.length ? arr[pos] : null;
}

function resolveKey(obj, key) {
  // Own properties only: prototype members (constructor, __proto__) stay invisible.
  if (obj !== null && typeof obj === "object" && !Array.isArray(obj) && Object.hasOwn(obj, key)) {
    const val = obj[key];
    return val === undefined ? null : val;
  }
  return null;
}

function buildNamespace(context) {
  const ns = {};
  if ("inputs" in (context ?? {})) ns.inputs = context.inputs ?? {};
  if ("steps" in (context ?? {})) ns.steps = context.steps ?? {};
  if ("item" in (context ?? {})) ns.item = context.item;
  if ("fanIn" in (context ?? {})) ns.fan_in = context.fanIn ?? {};
  const runId = context?.runId ?? "";
  const workflowDir = context?.workflowDir ?? "";
  ns.context = { run_id: runId, workflow_dir: workflowDir };
  return ns;
}

// ── Lexer ───────────────────────────────────────────────────────────────

const MULTI_OPS = new Set(["==", "!=", ">=", "<="]);
const SINGLE_PUNCT = new Set([">", "<", "|", "(", ")", "[", "]", ",", "."]);
const VALUE_TOKEN_TYPES = new Set(["IDENT", "NUMBER", "STRING", "RPAREN", "RBRACKET"]);
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/;
const IDENT_RE = /^[A-Za-z_][\w-]*/;

function tokenize(source) {
  const tokens = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const start = i;
      const quote = ch;
      i++;
      while (i < n && source[i] !== quote) i++;
      if (i >= n) throw new Error(`Unterminated string literal in expression '${source}'`);
      tokens.push({ type: "STRING", value: source.slice(start + 1, i), start, end: i + 1 });
      i++;
      continue;
    }
    const two = source.slice(i, i + 2);
    if (MULTI_OPS.has(two)) {
      tokens.push({ type: "OP", value: two, start: i, end: i + 2 });
      i += 2;
      continue;
    }
    const prevType = tokens.length > 0 ? tokens[tokens.length - 1].type : null;
    const canStartSignedNumber =
      (ch === "+" || ch === "-") &&
      !VALUE_TOKEN_TYPES.has(prevType) &&
      i + 1 < n &&
      (/\d/.test(source[i + 1]) || (source[i + 1] === "." && i + 2 < n && /\d/.test(source[i + 2])));
    if (/\d/.test(ch) || (ch === "." && i + 1 < n && /\d/.test(source[i + 1])) || canStartSignedNumber) {
      const m = NUMBER_RE.exec(source.slice(i));
      if (!m) throw new Error(`Invalid number literal near '${source.slice(i)}' in expression '${source}'`);
      const text = m[0];
      const num = /[.eE]/.test(text) ? parseFloat(text) : parseInt(text, 10);
      tokens.push({ type: "NUMBER", value: num, raw: text, start: i, end: i + text.length });
      i += text.length;
      continue;
    }
    if (SINGLE_PUNCT.has(ch)) {
      const type =
        ch === ">" || ch === "<" ? "OP"
        : ch === "|" ? "PIPE"
        : ch === "(" ? "LPAREN"
        : ch === ")" ? "RPAREN"
        : ch === "[" ? "LBRACKET"
        : ch === "]" ? "RBRACKET"
        : ch === "," ? "COMMA"
        : "DOT";
      tokens.push({ type, value: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    const idMatch = IDENT_RE.exec(source.slice(i));
    if (idMatch) {
      const text = idMatch[0];
      tokens.push({ type: "IDENT", value: text, start: i, end: i + text.length });
      i += text.length;
      continue;
    }
    throw new Error(`Unexpected character '${ch}' in expression '${source}'`);
  }
  return tokens;
}

// ── Recursive-descent parser & evaluator ────────────────────────────────

function isWordOp(tok, word) {
  return tok && tok.type === "IDENT" && tok.value === word;
}

function isCompStart(tokens, pos) {
  const tok = tokens[pos];
  if (!tok) return false;
  if (tok.type === "OP") return true;
  if (isWordOp(tok, "in")) return true;
  if (isWordOp(tok, "not") && isWordOp(tokens[pos + 1], "in")) return true;
  return false;
}

class Parser {
  constructor(source) {
    this.source = source;
    this.tokens = tokenize(source);
    this.pos = 0;
  }

  peek(offset = 0) {
    return this.tokens[this.pos + offset] ?? null;
  }

  consume() {
    return this.tokens[this.pos++] ?? null;
  }

  parseFull() {
    if (this.tokens.length === 0) return { kind: "lit", value: null };
    const node = this.parsePipeExpr({});
    if (this.peek() !== null) {
      const tok = this.peek();
      throw new Error(`Unexpected token '${tok.raw ?? tok.value}' in expression '${this.source}'`);
    }
    return node;
  }

  parsePipeExpr(stop = {}) {
    const startPos = this.pos;
    let node = this.parseOr();
    while (this.peek()?.type === "PIPE") {
      // Unparenthesized boolean/comparison expression before `|` is ambiguous
      // (upstream #3894): require parens or filtering the operand separately.
      if (!node.grouped && node.opLabel) {
        const pipeTok = this.consume();
        const segEnd = this.findPipeSegmentEnd();
        const nextSeg = this.source.slice(pipeTok.end, segEnd).trim();
        const head = this.source.slice(this.tokens[startPos].start, pipeTok.start).trim();
        throw new Error(
          `ambiguous filter precedence in '${this.source}': '| ${nextSeg}' would apply to the ` +
          `result of '${head}', not to an operand of '${node.opLabel}'. Filter the operand in its ` +
          `own expression instead.`,
        );
      }
      const pipeTok = this.consume();
      const filterStartTok = this.peek();
      if (!filterStartTok || filterStartTok.type !== "IDENT") {
        const raw = this.source.slice(pipeTok.end, this.findPipeSegmentEnd()).trim();
        throw new Error(`unknown filter '${raw}': ${FILTER_USAGE} (got '| ${raw}')`);
      }
      const name = this.consume().value;
      const hasParen = this.peek()?.type === "LPAREN";
      let hasArg = false;
      let argNode = null;
      if (hasParen) {
        this.consume(); // (
        if (this.peek()?.type === "RPAREN") {
          this.consume(); // )
          const raw = this.source.slice(filterStartTok.start, this.tokens[this.pos - 1].end).trim();
          if (ZERO_ARG_FILTERS.has(name)) {
            throw new Error(`${name}: expected '| ${name}' with no arguments or trailing tokens, got '| ${raw}'`);
          }
          throw new Error(`filter '${name}' used in an unsupported form (got '| ${raw}'): ${FILTER_USAGE}`);
        }
        hasArg = true;
        argNode = this.parsePipeExpr({ rparen: true, comma: true });
        if (this.peek()?.type === "COMMA") {
          // Reject multi-argument filter calls explicitly (#3893).
          const depthStart = this.findMatchingParenEnd(filterStartTok.end);
          const raw = this.source.slice(filterStartTok.start, depthStart).trim();
          throw new Error(`filter '${name}' used in an unsupported form (got '| ${raw}'): ${FILTER_USAGE}`);
        }
        if (this.peek()?.type !== "RPAREN") {
          throw new Error(`Expected ')' after argument to filter '${name}' in '${this.source}'`);
        }
        this.consume(); // )
      }
      const rawEndTok = this.tokens[this.pos - 1];
      const rawFilter = this.source.slice(filterStartTok.start, rawEndTok.end).trim();
      // Reject any trailing token after a filter segment other than the
      // enclosing delimiter or next pipe (matches upstream parity:
      // `default(0) > 5`, `join(',') extra`, `from_json)` all fail loudly).
      const after = this.peek();
      const allowedAfter =
        after === null ||
        after.type === "PIPE" ||
        (stop.rparen && after.type === "RPAREN") ||
        (stop.rbracket && after.type === "RBRACKET") ||
        (stop.comma && after.type === "COMMA");
      if (!allowedAfter) {
        const trailingEnd = this.findPipeSegmentEnd();
        const fullSeg = this.source.slice(filterStartTok.start, trailingEnd).trim();
        if (ZERO_ARG_FILTERS.has(name)) {
          throw new Error(`${name}: expected '| ${name}' with no arguments or trailing tokens, got '| ${fullSeg}'`);
        }
        throw new Error(`filter '${name}' used in an unsupported form (got '| ${fullSeg}'): ${FILTER_USAGE}`);
      }
      if (!REGISTERED_FILTERS.includes(name)) {
        throw new Error(`unknown filter '${name}': ${FILTER_USAGE} (got '| ${rawFilter}')`);
      }
      if (ZERO_ARG_FILTERS.has(name) && hasArg) {
        throw new Error(`${name}: expected '| ${name}' with no arguments or trailing tokens, got '| ${rawFilter}'`);
      }
      if (ONE_ARG_FILTERS.has(name) && name !== "default" && !hasArg) {
        throw new Error(`filter '${name}' used in an unsupported form (got '| ${rawFilter}'): ${FILTER_USAGE}`);
      }
      node = { kind: "filter", value: node, name, hasArg, argNode, rawFilter };
    }
    return node;
  }

  findPipeSegmentEnd() {
    let depth = 0;
    for (let i = this.pos; i < this.tokens.length; i++) {
      const t = this.tokens[i];
      if (t.type === "LPAREN" || t.type === "LBRACKET") depth++;
      else if (t.type === "RPAREN" || t.type === "RBRACKET") {
        if (depth === 0) return t.start;
        depth--;
      } else if (depth === 0 && (t.type === "PIPE" || t.type === "COMMA")) {
        return t.start;
      }
    }
    return this.source.length;
  }

  findMatchingParenEnd(fromOffset) {
    let depth = 0;
    for (let i = this.pos; i < this.tokens.length; i++) {
      const t = this.tokens[i];
      if (t.start < fromOffset) continue;
      if (t.type === "LPAREN") depth++;
      else if (t.type === "RPAREN") {
        if (depth === 0) return t.end;
        depth--;
      }
    }
    return this.source.length;
  }

  parseOr() {
    let left = this.parseAnd();
    while (isWordOp(this.peek(), "or")) {
      this.consume();
      const right = this.parseAnd();
      left = { kind: "or", left, right, opLabel: "or" };
    }
    return left;
  }

  parseAnd() {
    let left = this.parseNot();
    while (isWordOp(this.peek(), "and")) {
      this.consume();
      const right = this.parseNot();
      left = { kind: "and", left, right, opLabel: "and" };
    }
    return left;
  }

  parseNot() {
    if (isWordOp(this.peek(), "not") && !isWordOp(this.peek(1), "in")) {
      this.consume();
      return { kind: "not", inner: this.parseNot(), opLabel: "not" };
    }
    return this.parseComparison();
  }

  parseComparison() {
    const first = this.parsePostfix();
    if (!isCompStart(this.tokens, this.pos)) return first;
    const ops = [];
    const operands = [first];
    while (isCompStart(this.tokens, this.pos)) {
      const tok = this.consume();
      if (tok.type === "OP") ops.push(tok.value);
      else if (tok.value === "in") ops.push("in");
      else {
        this.consume(); // "in" after "not"
        ops.push("not in");
      }
      operands.push(this.parsePostfix());
    }
    return { kind: "cmp", ops, operands, opLabel: ops[0] };
  }

  parsePostfix() {
    let node = this.parsePrimary();
    while (true) {
      if (this.peek()?.type === "LBRACKET") {
        this.consume();
        const idxTok = this.consume();
        if (!idxTok || idxTok.type !== "NUMBER" || !/^-?\d+$/.test(idxTok.raw)) {
          throw new Error(`Invalid list index '${idxTok?.raw ?? idxTok?.value ?? ""}' in expression '${this.source}'`);
        }
        if (this.peek()?.type !== "RBRACKET") {
          throw new Error(`Expected ']' in expression '${this.source}'`);
        }
        this.consume();
        node = { kind: "index", target: node, index: idxTok.value };
      } else if (this.peek()?.type === "DOT") {
        this.consume();
        const seg = this.consume();
        if (!seg || (seg.type !== "IDENT" && seg.type !== "NUMBER")) {
          throw new Error(`Expected attribute name after '.' in expression '${this.source}'`);
        }
        const key = seg.type === "NUMBER" ? seg.raw : seg.value;
        node = { kind: "attr", target: node, key };
      } else {
        break;
      }
    }
    return node;
  }

  parsePrimary() {
    const tok = this.peek();
    if (!tok) throw new Error(`Unexpected end of expression '${this.source}'`);
    if (tok.type === "LPAREN") {
      this.consume();
      const inner = this.parsePipeExpr({ rparen: true });
      if (this.peek()?.type !== "RPAREN") {
        throw new Error(`Expected ')' in expression '${this.source}'`);
      }
      this.consume();
      return { kind: "group", inner, grouped: true };
    }
    if (tok.type === "LBRACKET") {
      this.consume();
      const items = [];
      while (this.peek()?.type === "COMMA") this.consume();
      while (this.peek() && this.peek().type !== "RBRACKET") {
        items.push(this.parsePipeExpr({ rbracket: true, comma: true }));
        while (this.peek()?.type === "COMMA") this.consume();
      }
      if (this.peek()?.type !== "RBRACKET") {
        throw new Error(`Expected ']' in expression '${this.source}'`);
      }
      this.consume();
      return { kind: "list", items };
    }
    if (tok.type === "STRING" || tok.type === "NUMBER") {
      this.consume();
      return { kind: "lit", value: tok.value };
    }
    if (tok.type === "IDENT") {
      this.consume();
      const lower = tok.value.toLowerCase();
      if (lower === "true") return { kind: "lit", value: true };
      if (lower === "false") return { kind: "lit", value: false };
      if (lower === "none" || lower === "null") return { kind: "lit", value: null };
      return { kind: "var", name: tok.value };
    }
    throw new Error(`Unexpected token '${tok.raw ?? tok.value}' in expression '${this.source}'`);
  }
}

function evalNode(node, ns) {
  switch (node.kind) {
    case "lit":
      return node.value;
    case "var":
      return resolveKey(ns, node.name);
    case "attr":
      return resolveKey(evalNode(node.target, ns), node.key);
    case "index":
      return resolveIndex(evalNode(node.target, ns), node.index);
    case "group":
      return evalNode(node.inner, ns);
    case "list":
      return node.items.map((item) => evalNode(item, ns));
    case "not":
      return !Boolean(evalNode(node.inner, ns));
    case "or": {
      // Short-circuit: skip RHS when LHS is truthy (upstream #4923).
      const left = evalNode(node.left, ns);
      if (Boolean(left)) return true;
      return Boolean(evalNode(node.right, ns));
    }
    case "and": {
      // Short-circuit: skip RHS when LHS is falsy (upstream #4923).
      const left = evalNode(node.left, ns);
      if (!Boolean(left)) return false;
      return Boolean(evalNode(node.right, ns));
    }
    case "cmp": {
      // Chained comparisons evaluated pairwise like Python (upstream #5203).
      let left = evalNode(node.operands[0], ns);
      for (let i = 0; i < node.ops.length; i++) {
        const right = evalNode(node.operands[i + 1], ns);
        if (!applyCompOp(node.ops[i], left, right)) return false;
        left = right;
      }
      return true;
    }
    case "filter": {
      const value = evalNode(node.value, ns);
      const argValue = node.hasArg ? evalNode(node.argNode, ns) : undefined;
      return applyFilterValue(node.name, value, node.hasArg, argValue, node.rawFilter);
    }
    default:
      throw new Error(`Unknown expression node '${node.kind}'`);
  }
}

function evaluateSimpleExpression(expr, namespace) {
  const parser = new Parser(expr.trim());
  const ast = parser.parseFull();
  return evalNode(ast, namespace);
}

// ── Template scanning & public API ──────────────────────────────────────

function isSingleExpression(stripped) {
  if (!(stripped.startsWith("{{") && stripped.endsWith("}}"))) return false;
  const inner = stripped.slice(2, -2);
  if (inner.trim() === "") return false;
  let quote = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "}" && i + 1 < inner.length && inner[i + 1] === "}") {
      return false;
    }
  }
  return true;
}

function findBlockClose(text, start) {
  let quote = null;
  for (let i = start + 2; i < text.length; i++) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "}" && i + 1 < text.length && text[i + 1] === "}") {
      return i;
    }
  }
  return -1;
}

function firstUnclosableBlock(text) {
  let i = 0;
  while (true) {
    const start = text.indexOf("{{", i);
    if (start === -1) return null;
    const close = findBlockClose(text, start);
    if (close === -1) {
      return text.indexOf("}}", start + 2) !== -1 ? "evaluated" : "verbatim";
    }
    i = close + 2;
  }
}

function interpolateExpressions(template, namespace) {
  const out = [];
  let i = 0;
  while (i < template.length) {
    const start = template.indexOf("{{", i);
    if (start === -1) {
      out.push(template.slice(i));
      break;
    }
    out.push(template.slice(i, start));
    let close = findBlockClose(template, start);
    if (close === -1) {
      const rawClose = template.indexOf("}}", start + 2);
      if (rawClose === -1) {
        out.push(template.slice(start));
        break;
      }
      close = rawClose;
    }
    const val = evaluateSimpleExpression(template.slice(start + 2, close).trim(), namespace);
    out.push(val !== null && val !== undefined ? String(val) : "");
    i = close + 2;
  }
  return out.join("");
}

export function evaluateExpression(template, context) {
  if (typeof template !== "string") return template;
  const namespace = buildNamespace(context);
  const stripped = template.trim();
  if (isSingleExpression(stripped)) {
    return evaluateSimpleExpression(stripped.slice(2, -2).trim(), namespace);
  }
  return interpolateExpressions(template, namespace);
}

export function evaluateCondition(condition, context) {
  const result = evaluateExpression(condition, context);
  if (typeof result === "string") {
    const lower = result.trim().toLowerCase();
    if (lower === "false") return false;
    if (lower === "true") return true;
  }
  return Boolean(result);
}

// ── Condition authoring validators (used by step validate()) ────────────

export function conditionIsNeverEvaluated(condition) {
  if (typeof condition !== "string") return false;
  if (condition === "") return false;
  const stripped = condition.trim();
  if (!stripped) return true;
  if (["true", "false"].includes(stripped.toLowerCase())) return false;
  if (!stripped.includes("{{")) return true;
  return firstUnclosableBlock(stripped) === "verbatim";
}

export function conditionHasMalformedExpressionBlock(condition) {
  if (typeof condition !== "string") return false;
  const stripped = condition.trim();
  if (!stripped || ["true", "false"].includes(stripped.toLowerCase())) return false;
  return firstUnclosableBlock(stripped) === "evaluated";
}

export function conditionIsInterpolatedToText(condition) {
  if (typeof condition !== "string") return false;
  const stripped = condition.trim();
  if (!stripped || !stripped.includes("{{")) return false;
  if (conditionIsNeverEvaluated(condition) || conditionHasMalformedExpressionBlock(condition)) {
    return false;
  }
  return !isSingleExpression(stripped);
}

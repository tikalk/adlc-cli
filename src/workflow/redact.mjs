// Shared secret redaction for text bound for logs, notifiers, persisted run
// state, or the pushed run ref (ADR-478). Extracted from steps/shell.mjs so
// the refs transport can redact without importing a step implementation.

// Secret-shaped env var names whose values never appear in outbound text.
const SECRET_ENV_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL|JWT/i;
// Well-known token formats (GitLab, GitHub, Slack, Anthropic/OpenAI-style keys, JWTs).
const TOKEN_PATTERNS = [
  /\bglpat-[A-Za-z0-9_-]{10,}/g,
  /\bgl(?:dt|rt|cbt|ptt|ft|ffct|imt|oas|agent|soat)-[A-Za-z0-9_-]{10,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
];

// An auth header up to the first character of its value, with a known scheme kept.
export const AUTH_HEADER =
  /\b(authorization|private-token|x-api-key)([ \t]*[:=](?:[ \t]*\r?\n)?[ \t]*)((?:bearer|basic|token|bot|digest|negotiate|apikey|key)[ \t]+)?(?=\S)/gi;

/** userinfo in URLs: https://user:token@host → https://***@host */
export function redactUrlUserinfo(text) {
  return text.replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@]+@/gi, "$1***@");
}

/** Masks well-known token formats and the values of secret-named env vars. */
export function tokenRedactor(env = process.env) {
  const values = Object.entries(env)
    .filter(([name, value]) => value && value.length >= 8 && SECRET_ENV_NAME.test(name))
    .map(([, value]) => value);
  return (text) => {
    let out = text;
    for (const re of TOKEN_PATTERNS) out = out.replace(re, "***");
    for (const value of values) out = out.split(value).join("***");
    return out;
  };
}

/** Mask credentials in text bound for logs, notifiers or persisted run state. */
export function redactSecrets(text, env = process.env) {
  const out = redactUrlUserinfo(text)
    // Authorization-style headers and key=value pairs: everything after the
    // separator to the end of the line is masked, keeping only a known auth
    // scheme. Multi-parameter schemes (AWS SigV4, Digest) carry credentials
    // past the first word, and over-masking an error message costs nothing.
    // A value on the next line (YAML, folded header) is masked too.
    // A `\"` followed only by JSON punctuation/whitespace to end-of-line is
    // a one-line JSON string's closing quote (park masks state.json in
    // place; resume parses it) — it is preserved, never masked (284).
    // Disambiguated from Digest-style `username=\"u\"` by counting
    // unescaped quotes: exactly one means JSON-close.
    .replace(/\b(authorization|private-token|x-api-key)([ \t]*[:=](?:[ \t]*\r?\n)?[ \t]*)((?:bearer|basic|token|bot|digest|negotiate|apikey|key)[ \t]+)?([^\s][^\r\n]*)/gi,
      (m, p1, p2, p3, secret) => {
        const unescaped = [...secret.matchAll(/\\.|(\")/g)].filter((x) => x[1]).map((x) => x.index);
        if (unescaped.length === 1 && /^[,\s}\]]*$/.test(secret.slice(unescaped[0] + 1))) {
          return `${p1}${p2}${p3 ?? ""}***${secret.slice(unescaped[0])}`;
        }
        return `${p1}${p2}${p3 ?? ""}***`;
      });
  return tokenRedactor(env)(out);
}

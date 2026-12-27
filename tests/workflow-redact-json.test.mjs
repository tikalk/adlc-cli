// adlc-workspace#373: a pushed .json/.jsonl run file that parsed before redaction still
// parses after it, and holds no secret. All secrets here are made up.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { redactRunDir } from "../src/workflow/refs.mjs";
import { redactSecrets } from "../src/workflow/redact.mjs";

const SECRET = "made-up-value-0001";
// Assembled, so that no scanner takes this file for a leak.
const TOKEN = ["glpat", "madeUp0000madeUp0000"].join("-");

/** Redacts one run file the way a push does and returns its new text. */
function redactFile(name, text, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "adlc-redact-json-"));
  try {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    const rewritten = redactRunDir(dir, env);
    const out = readFileSync(file, "utf-8");
    assert.equal(rewritten, out === text ? 0 : 1);
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const json = (value, env) => {
  const out = redactFile("state.json", typeof value === "string" ? value : JSON.stringify(value), env);
  return { out, doc: JSON.parse(out) };
};
const clean = (out, ...secrets) => {
  for (const s of [SECRET, TOKEN, ...secrets]) assert.ok(!out.includes(s), `leaked: ${out}`);
};

test("a secret at the end of a string", () => {
  const { out, doc } = json({ cmd: `curl -H PRIVATE-TOKEN: ${SECRET}`, next: 1 });
  clean(out);
  assert.deepEqual(doc, { cmd: "curl -H PRIVATE-TOKEN: ***", next: 1 });
});

test("a nested, escaped string keeps the text after a quoted header", () => {
  const cmd = `curl -s -H "Authorization: Bearer ${SECRET}" "https://git.example/api" | jq '.id'`;
  const { out, doc } = json({ steps: [{ output: { cmd } }] });
  clean(out);
  assert.equal(
    doc.steps[0].output.cmd,
    `curl -s -H "Authorization: Bearer ***" "https://git.example/api" | jq '.id'`,
  );
});

test("one-line JSON keeps the keys after the secret, for every header name", () => {
  for (const header of ["PRIVATE-TOKEN: ", "Authorization: Bearer ", "X-Api-Key=", "authorization: "]) {
    const { out, doc } = json(`{"cmd":"${header}${SECRET}","status":"failed","n":3}`);
    clean(out);
    assert.deepEqual(doc, { cmd: `${header}***`, status: "failed", n: 3 });
  }
});

test("JSONL: only the line with the secret changes", () => {
  const second = '{ "b" : 1.0,  "c":"kept" }';
  const out = redactFile("log.jsonl", `{"a":"PRIVATE-TOKEN: ${SECRET}","z":1}\n${second}\n`);
  clean(out);
  const lines = out.split("\n");
  assert.deepEqual(JSON.parse(lines[0]), { a: "PRIVATE-TOKEN: ***", z: 1 });
  assert.equal(lines[1], second);
  assert.equal(lines[2], "");
});

test("a secret in an object key; keys that become equal are both kept", () => {
  const { out, doc } = json({
    [`PRIVATE-TOKEN: ${SECRET}`]: "one",
    "PRIVATE-TOKEN: another-made-up": "two",
    "PRIVATE-TOKEN: ***": "three",
    [TOKEN]: { [TOKEN]: 1 },
  });
  clean(out, "another-made-up");
  assert.deepEqual(Object.values(doc).slice(0, 3), ["one", "two", "three"]);
  assert.equal(Object.keys(doc).length, 4);
  assert.deepEqual(doc["***"], { "***": 1 });
});

test("JSON held in a string stays valid at every level", () => {
  const inner = JSON.stringify({ input: { cmd: `x -H 'PRIVATE-TOKEN: ${SECRET}' y` }, cost: 0 });
  const line = JSON.stringify({ t: "2026-01-01", line: JSON.stringify({ part: inner, k: TOKEN }) });
  const out = redactFile("steps/execute.events.jsonl", `${line}\n`);
  clean(out);
  const level1 = JSON.parse(JSON.parse(out).line);
  assert.equal(level1.k, "***");
  assert.deepEqual(JSON.parse(level1.part), { input: { cmd: "x -H 'PRIVATE-TOKEN: ***' y" }, cost: 0 });
});

test("a file and a line that do not parse still get the text redaction", () => {
  const broken = `{"a":"PRIVATE-TOKEN: ${SECRET}","b":`;
  assert.equal(redactFile("state.json", broken), redactSecrets(broken, {}));
  const out = redactFile("log.jsonl", `${broken}\n{"c":"${TOKEN}","d":1}\n`);
  clean(out);
  assert.deepEqual(JSON.parse(out.split("\n")[1]), { c: "***", d: 1 });
  // A header whose value stands on the next line, in lines that do not parse.
  clean(redactFile("log.jsonl", `authorization:\n${SECRET} x\n`));
});

test("nothing to redact: byte-identical", () => {
  const text = '{\r\n\t"n": 1.0, "big": 12345678901234567890, "u": "\\u00e9\\/", "d": 1, "d": 2 }\r\n\r\n';
  assert.equal(redactFile("state.json", text), text);
  assert.equal(redactFile("log.jsonl", `${text}{"a": 1e2}\n\n`), `${text}{"a": 1e2}\n\n`);
  const done = JSON.stringify({ a: 'curl -H "PRIVATE-TOKEN: ***" https://git.example' });
  assert.equal(redactFile("state.json", done), done);
});

test("redacting one string leaves all other bytes alone", () => {
  const rest = '"big": 12345678901234567890,\n  "f": 1.0, "u": "\\u00e9", "__proto__": {"x": 1}, "2": 0, "1": 0\n}\n';
  assert.equal(redactFile("state.json", `{\n  "k": "${TOKEN}", ${rest}`), `{\n  "k": "***", ${rest}`);
});

test("the end of the value is not certain: the rest of the string is masked", () => {
  for (const [text, kept] of [
    // Multi-parameter schemes and unquoted values.
    [`Authorization: AWS4-HMAC-SHA256 Credential=a, Signature=${SECRET}`, "Authorization: ***"],
    [`"Authorization: Digest username="u", response="${SECRET}""`, '"Authorization: Digest ***'],
    [`PRIVATE-TOKEN: abc ${SECRET}`, "PRIVATE-TOKEN: ***"],
    [`"Authorization: Digest realm=" x", response="${SECRET}""`, '"Authorization: Digest ***'],
    // A quote that closes in the middle of a word, or never.
    [`-H "PRIVATE-TOKEN: ab"${SECRET} x`, '-H "PRIVATE-TOKEN: ***'],
    [`-H "PRIVATE-TOKEN: "'${SECRET}' x`, '-H "PRIVATE-TOKEN: ***'],
    [`-H "PRIVATE-TOKEN: ab ${SECRET}`, '-H "PRIVATE-TOKEN: ***'],
    // A value that may go on in the next line: wrapped base64, folded header, quoted newline.
    [`Authorization: Basic abc\n${SECRET}\nok`, "Authorization: Basic ***"],
    [`Authorization: abc\n  ${SECRET}`, "Authorization: ***"],
    [`"X-Api-Key: a\n${SECRET}" x`, '"X-Api-Key: ***'],
  ]) {
    const { out, doc } = json({ text, after: true });
    clean(out);
    assert.deepEqual(doc, { text: kept, after: true });
  }
});

test("the end of the value is certain: the text after it is kept", () => {
  for (const [text, kept] of [
    [`GET / HTTP/1.1\nAuthorization: Bearer ${SECRET}\nHost: a\n\nbody`, "GET / HTTP/1.1\nAuthorization: Bearer ***\nHost: a\n\nbody"],
    [`PRIVATE-TOKEN: ${SECRET}\r\n\r\nbody`, "PRIVATE-TOKEN: ***\r\n\r\nbody"],
    [`a -H 'X-Api-Key: ${SECRET}' b -H "PRIVATE-TOKEN: ${SECRET}"; c`, `a -H 'X-Api-Key: ***' b -H "PRIVATE-TOKEN: ***"; c`],
    [`sh -c "curl -H \\"PRIVATE-TOKEN: ${SECRET}\\" u"`, 'sh -c "curl -H \\"PRIVATE-TOKEN: ***\\" u"'],
    [`git clone https://u:${SECRET}@git.example/a.git && ls`, "git clone https://***@git.example/a.git && ls"],
  ]) {
    const { out, doc } = json({ text });
    clean(out);
    assert.equal(doc.text, kept);
  }
});

test("values of secret-named env vars: escaped, as a number, and across JSON values", () => {
  const env = { MY_TOKEN: 'quo"te\\secret', PIN_SECRET: "1234567890", PAIR_PASSWORD: 'x","y":"z1' };
  const { out, doc } = json({ a: `v=${env.MY_TOKEN};`, pin: 1234567890, n: 12 }, env);
  assert.deepEqual(doc, { a: "v=***;", pin: "***", n: 12 });
  clean(out, "1234567890");
  // A value that spans several JSON values: hiding it wins over valid JSON.
  assert.ok(!redactFile("state.json", '{"a":"x","y":"z1"}', env).includes(env.PAIR_PASSWORD));
});

test("a URL in one string and an @ in the next is not a login", () => {
  const text = '{"u":"https://","mail":"a@git.example"}';
  assert.equal(redactFile("state.json", text), text);
});

test("large strings and deep nesting do not overflow", () => {
  const { out } = json({ big: `${'\\"\n'.repeat(400_000)}${TOKEN}` });
  clean(out);
  const deep = `${"[".repeat(5_000)}"${TOKEN}"${"]".repeat(5_000)}`;
  clean(json(deep).out);
});

test("other files keep the plain text redaction", () => {
  const text = `{"a":"PRIVATE-TOKEN: ${SECRET}","b":1}`;
  assert.equal(redactFile("step.log", text), redactSecrets(text, {}));
});

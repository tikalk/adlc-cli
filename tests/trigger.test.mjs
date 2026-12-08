import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(REPO_ROOT, "bin", "adlc-cli.mjs");

// Fixture: workspace.yml with two slack collectors, one with open.* enabled.
const WS_OPEN = `factory:
  name: demo
  triggers:
    - name: slash-dispatch
      workflow: factory
      collector:
        kind: slack
        channelIds:
          - C123
        projectPaths:
          - g/p
    - name: slash-open
      workflow: factory
      collector:
        kind: slack
        channelIds:
          - C123
        projectPaths:
          - g/p
        open:
          enabled: true
          titleMax: 200
          detailsMax: 2000
          rateLimit:
            unit: Minute
            requestsPerUnit: 10
`;

const WS_NO_OPEN = `factory:
  name: demo
  triggers:
    - name: slash-dispatch
      workflow: factory
      collector:
        kind: slack
        channelIds:
          - C123
        projectPaths:
          - g/p
`;

function writeWs(dir, content) {
  mkdirSync(join(dir, ".adlc"), { recursive: true });
  writeFileSync(join(dir, ".adlc", "workspace.yml"), content);
}

test("trigger render argo-events emits collector values with open.*", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "adlc-test-"));
  try {
    writeWs(tmp, WS_OPEN);
    const r = await exec(process.execPath, [BIN, "trigger", "render", "--backend", "argo-events"], { cwd: tmp });
    assert.match(r.stdout, /collectors:/);
    assert.match(r.stdout, /open:/);
    assert.match(r.stdout, /enabled: true/);
    assert.match(r.stdout, /requestsPerUnit: 10/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("trigger render without open omits the open key", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "adlc-test-"));
  try {
    writeWs(tmp, WS_NO_OPEN);
    const r = await exec(process.execPath, [BIN, "trigger", "render", "--backend", "argo-events"], { cwd: tmp });
    assert.doesNotMatch(r.stdout, /open:/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("trigger render rejects bad rateLimit unit", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "adlc-test-"));
  try {
    writeWs(tmp,
      WS_OPEN.replace("unit: Minute", "unit: Fortnight"));
    const r = await exec(process.execPath, [BIN, "trigger", "render", "--backend", "argo-events"], { cwd: tmp }).catch((e) => e);
    assert.equal(r.code ?? r.exitCode, 1);
    assert.match(String(r.stderr ?? r.stdout), /unit/i);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("trigger render rejects non-argo-events backend", async () => {
  const r = await exec(process.execPath, [BIN, "trigger", "render", "--backend", "bogus"], { cwd: tmpdir() }).catch((e) => e);
  assert.equal(r.code ?? r.exitCode, 1);
});

test("trigger unknown subcommand exits 1 with usage", async () => {
  const r = await exec(process.execPath, [BIN, "trigger", "bogus"]).catch((e) => e);
  assert.equal(r.code ?? r.exitCode, 1);
  assert.match(String(r.message ?? r.stderr ?? r.stdout), /unknown trigger command|usage/i);
});

test("trigger render fails closed on unknown collector kind", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "adlc-test-"));
  try {
    mkdirSync(join(tmp, ".adlc"), { recursive: true });
    writeFileSync(join(tmp, ".adlc", "workspace.yml"),
      WS_OPEN.replace("kind: slack", "kind: slakc"));
    const r = await exec(process.execPath, [BIN, "trigger", "render", "--backend", "argo-events"], { cwd: tmp }).catch((e) => e);
    assert.equal(r.code ?? r.exitCode, 1);
    assert.match(String(r.stderr ?? r.stdout), /slakc|unknown kind/i);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("trigger render fails closed on missing workflow", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "adlc-test-"));
  try {
    mkdirSync(join(tmp, ".adlc"), { recursive: true });
    writeFileSync(join(tmp, ".adlc", "workspace.yml"),
      WS_OPEN.replace("      workflow: factory\n", ""));
    const r = await exec(process.execPath, [BIN, "trigger", "render", "--backend", "argo-events"], { cwd: tmp }).catch((e) => e);
    assert.equal(r.code ?? r.exitCode, 1);
    assert.match(String(r.stderr ?? r.stdout), /workflow/i);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("trigger render rejects unsafe workspace name", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "adlc-test-"));
  try {
    mkdirSync(join(tmp, ".adlc"), { recursive: true });
    writeFileSync(join(tmp, ".adlc", "workspace.yml"),
      WS_OPEN.replace("  name: demo", "  name: 'evil: x # y'"));
    const r = await exec(process.execPath, [BIN, "trigger", "render", "--backend", "argo-events"], { cwd: tmp }).catch((e) => e);
    assert.equal(r.code ?? r.exitCode, 1);
    assert.match(String(r.stderr ?? r.stdout), /name/i);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("trigger render accepts --backend= form", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "adlc-test-"));
  try {
    writeWs(tmp, WS_NO_OPEN);
    const r = await exec(process.execPath, [BIN, "trigger", "render", "--backend=argo-events"], { cwd: tmp });
    assert.match(r.stdout, /collectors:/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

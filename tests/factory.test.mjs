import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { join, resolve, dirname, delimiter } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(REPO_ROOT, "bin", "adlc-cli.mjs");

test("factory setup without agent errors", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "adlc-test-"));
  try {
    const r = await exec(process.execPath, [BIN, "factory", "setup"], { cwd: tmp }).catch((e) => e);
    assert.equal(r.code ?? r.exitCode, 1);
    assert.match(String(r.stderr ?? r.stdout), /agent required/i);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("factory setup with invalid provider errors", async () => {
  const r = await exec(process.execPath, [BIN, "factory", "setup", "--provider", "bogus"]).catch((e) => e);
  assert.equal(r.code ?? r.exitCode, 1);
  assert.match(String(r.stderr ?? r.stdout), /must be one of/i);
});

test("factory setup without installed skill errors", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "adlc-test-"));
  try {
    const r = await exec(process.execPath, [BIN, "factory", "setup", "-a", "opencode"], { cwd: tmp }).catch((e) => e);
    assert.equal(r.code ?? r.exitCode, 1);
    assert.match(String(r.stderr ?? r.stdout), /not installed/i);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("factory help shows setup", async () => {
  const r = await exec(process.execPath, [BIN, "factory", "help"]).catch((e) => e);
  assert.match(String(r.stdout ?? ""), /setup/);
});

for (const args of [
  ["factory", "--help"],
  ["factory", "-h"],
  ["factory", "setup", "--help"],
  ["factory", "setup", "-h"],
  ["factory", "setup", "--provider", "bogus", "--help"],
]) {
  test(`${args.join(" ")} prints help and exits 0`, async () => {
    const tmp = mkdtempSync(join(tmpdir(), "adlc-test-"));
    try {
      const r = await exec(process.execPath, [BIN, ...args], { cwd: tmp });
      assert.match(String(r.stdout ?? ""), /adlc-cli factory <command>/);
      assert.match(String(r.stdout ?? ""), /--provider/);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
}

test("factory setup --help and -h do not spawn configured agent when preconditions are met", { skip: process.platform === "win32" }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), "adlc-test-"));
  try {
    const skillDir = join(tmp, ".agents", "skills", "factory-setup");
    const adlcDir = join(tmp, ".adlc");
    const binDir = join(tmp, "bin");
    const marker = join(tmp, "agent-spawned");
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(adlcDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: factory-setup\ndescription: stub\n---\nstub\n"
    );
    writeFileSync(
      join(adlcDir, "init-options.json"),
      JSON.stringify({ agent: "opencode" })
    );
    const fakeOpencode = join(binDir, "opencode");
    writeFileSync(fakeOpencode, '#!/bin/sh\necho spawned > "$ADLC_TEST_MARKER"\nexit 0\n');
    chmodSync(fakeOpencode, 0o755);

    const env = {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      ADLC_TEST_MARKER: marker,
      ADLC_MOCK_AGENT: "",
    };

    for (const flag of ["--help", "-h"]) {
      const r = await exec(process.execPath, [BIN, "factory", "setup", flag], { cwd: tmp, env });
      assert.match(String(r.stdout ?? ""), /adlc-cli factory <command>/);
      assert.match(String(r.stdout ?? ""), /--provider/);
      assert.equal(existsSync(marker), false, `expected ${flag} not to spawn opencode`);
    }

    // Positive control: prove the fixture reaches the configured agent without --help/-h.
    await exec(process.execPath, [BIN, "factory", "setup"], { cwd: tmp, env });
    assert.equal(existsSync(marker), true, "expected fixture without help flag to spawn opencode");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("factory unknown subcommand exits 1 with usage", async () => {
  const r = await exec(process.execPath, [BIN, "factory", "bogus"]).catch((e) => e);
  assert.equal(r.code ?? r.exitCode, 1);
  assert.match(String(r.message ?? r.stderr ?? r.stdout), /unknown factory command|usage/i);
});

test("default help includes factory setup", async () => {
  const r = await exec(process.execPath, [BIN]).catch((e) => e);
  assert.match(String(r.stdout ?? ""), /factory setup/);
});

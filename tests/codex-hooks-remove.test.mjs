// adlc-cli#144: Codex hooks for installed skills only, no global Codex
// prompts, root-resolved Codex dispatcher path, and `skills remove` undoing
// everything `skills add` wrote (skill files included).
//
// cmdAdd/cmdRemove run for real against a temp project. One boundary is
// stubbed: `npx` (a PATH stub that logs its argv), and HOME points into the
// temp dir so the legacy ~/.codex/prompts cleanup never touches the real home.

import { it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHooks, installHooks } from "../src/hooks.mjs";
import { getHookAgentConfig, getAgent } from "../src/registry.mjs";

const exec = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(REPO_ROOT, "bin", "adlc-cli.mjs");
const run = async (args, { cwd, env } = {}) => {
  try {
    const { stdout, stderr } = await exec(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, ...env } });
    return { status: 0, stdout, stderr };
  } catch (e) {
    return { status: typeof e.code === "number" ? e.code : 1, stdout: e.stdout || "", stderr: e.stderr || "" };
  }
};

const MANIFEST = {
  hooks: {
    session_start: [
      { skill: "kept-skill", description: "installed" },
      { skill: "absent-skill", description: "not installed" },
    ],
    stop: [{ skill: "absent-skill", description: "not installed" }],
  },
};

const skillMd = (name) => `---\nname: ${name}\ndescription: Fixture skill ${name}.\n---\n\n# ${name}\n`;

function project({ skills = ["kept-skill"] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "adlc-144-"));
  for (const name of skills) {
    mkdirSync(join(dir, ".agents", "skills", name), { recursive: true });
    writeFileSync(join(dir, ".agents", "skills", name, "SKILL.md"), skillMd(name), "utf-8");
  }
  // Local source dir carrying the hooks manifest.
  mkdirSync(join(dir, "src-skills"), { recursive: true });
  writeFileSync(join(dir, "src-skills", ".hooks.json"), JSON.stringify(MANIFEST), "utf-8");

  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(dir, "npx.log");
  writeFileSync(join(bin, "npx"), `#!/bin/sh\necho "$@" >> "${log}"\nexit 0\n`, "utf-8");
  chmodSync(join(bin, "npx"), 0o755);
  writeFileSync(join(bin, "npx.cmd"), `@echo off\r\necho %* >> "${log}"\r\nexit /b 0\r\n`, "utf-8");

  const pathValue = [bin, process.env.PATH].filter(Boolean).join(delimiter);
  const env = { PATH: pathValue, HOME: home, USERPROFILE: home };
  if (process.platform === "win32") env.Path = pathValue;
  return {
    dir,
    home,
    env,
    exists: (rel) => existsSync(join(dir, rel)),
    read: (rel) => readFileSync(join(dir, rel), "utf-8"),
    npxCalls: () => (existsSync(log) ? readFileSync(log, "utf-8").trim().split(/\r?\n/) : []),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

it("resolveHooks: allowedSkills drops handlers of uninstalled skills and empty events", () => {
  const resolved = resolveHooks(MANIFEST, getHookAgentConfig("codex"), ["kept-skill"]);
  assert.deepEqual(Object.keys(resolved), ["session_start"]);
  assert.deepEqual(resolved.session_start.map((h) => h.skill), ["kept-skill"]);
  // No filter → every handler (back-compat).
  const all = resolveHooks(MANIFEST, getHookAgentConfig("codex"));
  assert.deepEqual(Object.keys(all).sort(), ["session_start", "stop"]);
});

it("codex hook command resolves the dispatcher from the git root, not the cwd", () => {
  const p = project();
  try {
    const resolved = resolveHooks(MANIFEST, getHookAgentConfig("codex"), ["kept-skill"]);
    installHooks("codex", p.dir, resolved, ".agents/skills");
    const toml = p.read(".codex/config.toml");
    assert.match(toml, /git rev-parse --show-toplevel/);
    assert.ok(!toml.includes("absent-skill"), "uninstalled skill must not be wired");
  } finally {
    p.cleanup();
  }
});

it("skills add -a codex: no global prompts, hooks only for installed skills, trust note", async () => {
  const p = project();
  try {
    const r = await run(["skills", "add", "src-skills", "-a", "codex"], { cwd: p.dir, env: p.env });
    assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr || r.stdout}`);
    assert.equal(getAgent("codex").commands_dir, null);
    assert.ok(!existsSync(join(p.home, ".codex", "prompts")), "must not write ~/.codex/prompts");
    const toml = p.read(".codex/config.toml");
    assert.match(toml, /kept-skill/);
    assert.ok(!toml.includes("absent-skill"));
    assert.match(r.stdout, /Trust all and continue/);
  } finally {
    p.cleanup();
  }
});

it("skills remove -a codex: removes skills via npx, legacy generated prompts, hooks, dispatcher", async () => {
  const p = project();
  try {
    assert.equal((await run(["skills", "add", "src-skills", "-a", "codex"], { cwd: p.dir, env: p.env })).status, 0);
    // Legacy pre-#144 prompts: one generated, one user-authored.
    const prompts = join(p.home, ".codex", "prompts");
    mkdirSync(prompts, { recursive: true });
    writeFileSync(join(prompts, "kept-skill.md"), "<!-- generated by adlc-cli -->\nbody\n", "utf-8");
    writeFileSync(join(prompts, "mine.md"), "my own prompt\n", "utf-8");

    const r = await run(["skills", "remove", "-a", "codex"], { cwd: p.dir, env: p.env });
    assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr || r.stdout}`);
    const removeCall = p.npxCalls().find((l) => / remove /.test(l));
    assert.ok(removeCall, "npx skills remove must run");
    assert.match(removeCall, /-a codex -s kept-skill -y/);
    assert.ok(!existsSync(join(prompts, "kept-skill.md")), "generated legacy prompt removed");
    assert.ok(existsSync(join(prompts, "mine.md")), "user prompt kept");
    assert.ok(!p.exists(".agents/dispatcher.mjs"));
    assert.ok(!p.exists(".hooks.json"));
    const toml = p.exists(".codex/config.toml") ? p.read(".codex/config.toml") : "";
    assert.ok(!toml.includes("kept-skill"), "hook entries removed");
  } finally {
    p.cleanup();
  }
});

it("skills remove --skill: removes one skill, re-wires hooks for the rest, keeps dispatcher", async () => {
  const both = { hooks: { session_start: [{ skill: "kept-skill" }, { skill: "gone-skill" }] } };
  const p = project({ skills: ["kept-skill", "gone-skill"] });
  try {
    writeFileSync(join(p.dir, "src-skills", ".hooks.json"), JSON.stringify(both), "utf-8");
    assert.equal((await run(["skills", "add", "src-skills", "-a", "codex"], { cwd: p.dir, env: p.env })).status, 0);
    assert.match(p.read(".codex/config.toml"), /gone-skill/);

    const r = await run(["skills", "remove", "-a", "codex", "--skill", "gone-skill"], { cwd: p.dir, env: p.env });
    assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr || r.stdout}`);
    assert.match(p.npxCalls().find((l) => / remove /.test(l)), /-s gone-skill -y/);
    const toml = p.read(".codex/config.toml");
    assert.match(toml, /kept-skill/);
    assert.ok(!toml.includes("gone-skill"), "removed skill's hook dropped");
    assert.ok(p.exists(".agents/dispatcher.mjs"), "dispatcher stays for remaining skills");
  } finally {
    p.cleanup();
  }
});

it("skills remove: purges skill dirs and lock entries npx left behind", async () => {
  const p = project();
  try {
    assert.equal((await run(["skills", "add", "src-skills", "-a", "codex"], { cwd: p.dir, env: p.env })).status, 0);
    writeFileSync(join(p.dir, "skills-lock.json"), JSON.stringify({ version: 1, skills: { "kept-skill": {} } }), "utf-8");
    // The npx stub removes nothing — like skills@1.5.18.
    const r = await run(["skills", "remove", "-a", "codex"], { cwd: p.dir, env: p.env });
    assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr || r.stdout}`);
    assert.ok(!p.exists(".agents"), ".agents fully removed");
    assert.ok(!p.exists("skills-lock.json"), "empty lock removed");
    assert.ok(!p.exists(".codex"), "empty .codex removed");
  } finally {
    p.cleanup();
  }
});

// Gemini has two names: `gemini` (run profile: `agent run -a gemini`) and
// `gemini-cli` (agent registry: `skills add -a gemini-cli`). `workspace
// setup -a <agent>` uses one value for both its skill installs and its
// `commands:` / `goal` (`agent run`), so either name must work everywhere.
// A production review failed with `workspace setup -a gemini-cli`:
// "Unsupported agent for run: \"gemini-cli\"" at its first `agent run`
// command (adlc-workspace review, 2026-12-27).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AGENTS,
  RUN_PROFILES,
  getAgent,
  getRunProfile,
  installAgentKey,
  resolveNpxAgent,
  runAgentKey,
} from "../src/registry.mjs";
import { buildRunCommand } from "../src/run.mjs";

test("agent run accepts gemini-cli as gemini", () => {
  assert.equal(runAgentKey("gemini-cli"), "gemini");
  assert.equal(getRunProfile("gemini-cli"), RUN_PROFILES.gemini);
  const a = buildRunCommand("gemini-cli", "hello");
  const b = buildRunCommand("gemini", "hello");
  assert.equal(a.cmd, "gemini");
  assert.deepEqual(a.args, b.args);
});

test("skill installs accept gemini as gemini-cli", () => {
  assert.equal(installAgentKey("gemini"), "gemini-cli");
  assert.equal(getAgent("gemini"), AGENTS["gemini-cli"]);
  assert.equal(resolveNpxAgent("gemini"), resolveNpxAgent("gemini-cli"));
});

test("other agent names are unchanged", () => {
  for (const k of ["opencode", "claude-code", "goose", "codex"]) {
    assert.equal(runAgentKey(k), k);
    assert.equal(installAgentKey(k), k);
  }
  assert.throws(() => getRunProfile("no-such-agent"), /Unsupported agent for run: "no-such-agent"/);
  assert.equal(getAgent("no-such-agent"), null);
});

test("the skills command converts -a gemini to gemini-cli where it builds its agent list", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/commands/skills.mjs", import.meta.url), "utf-8");
  assert.match(src, /flags\.agents\.map\(installAgentKey\)/);
  assert.match(src, /\(flags\.agents \|\| \[\]\)\.map\(installAgentKey\)/);
});

test("a per-agent step setting keyed by either Gemini name applies to both", async () => {
  const { resolveAgentSetting } = await import("../src/workflow/steps/agent.mjs");
  // Before the aliases, `gemini-cli` could not run at all; now it runs, so a
  // map keyed `gemini` (e.g. a read-only plan mode) must not fall through to
  // a laxer default for it -- and the other way round.
  assert.equal(resolveAgentSetting({ gemini: "plan", default: "build" }, null, "gemini-cli"), "plan");
  assert.equal(resolveAgentSetting({ "gemini-cli": "plan", default: "build" }, null, "gemini"), "plan");
  // An exact key still wins, and other agents are unchanged.
  assert.equal(resolveAgentSetting({ gemini: "a", "gemini-cli": "b" }, null, "gemini-cli"), "b");
  assert.equal(resolveAgentSetting({ opencode: "plan", default: "build" }, null, "claude-code"), "build");
  // Only own keys count: "constructor" is not a setting.
  assert.equal(resolveAgentSetting({ default: "build" }, null, "constructor"), "build");
});

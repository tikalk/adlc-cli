// Run-end settle (adlc-workspace#467): both bundled factory runners call the
// factory-runbook skill's settle-run.sh once, as the LAST step, after the run
// (and its checks, where a runner has any — the lane's `checks` step, not
// these workflows). Reference implementation: adlc-argo-wf!168
// (charts/adlc-mission-runner/files/workflows/factory-lane/workflow.yml).
//
// adlc-cli's bundled workflows declare no checks step, so settle passes
// `--checks none` (the flag's documented meaning: this runner has NO checks
// step) and --run-status succeeded: a failed `execute` stops the engine
// before settle, so settle only ever runs on a completed run. Missing
// settle-run.sh, ADLC_RUN_ID or the run's state.json/.created_at exits 1
// BEFORE settle-run.sh is called (fail-closed, like the lane).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WorkflowEngine, RunStatus, validateWorkflow } from "../src/workflow/engine.mjs";
import { STEP_REGISTRY } from "../src/workflow/registry.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const WORKFLOWS = {
  supervised: join(ROOT, "workflows", "factory", "supervised", "workflow.yml"),
  autonomous: join(ROOT, "workflows", "factory", "autonomous", "workflow.yml"),
};

const temps = [];
function tempDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}
process.on("exit", () => {
  for (const d of temps) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

// ── Shape: the step exists, is last, and is wired correctly ────────────────

for (const [name, path] of Object.entries(WORKFLOWS)) {
  test(`factory-${name}: settle exists, is the LAST step, and validates`, async () => {
    const engine = new WorkflowEngine(tempDir(`settle-shape-${name}-`));
    const def = await engine.loadWorkflow(path);
    assert.deepEqual(validateWorkflow(def, STEP_REGISTRY), []);

    const steps = def.steps.map((s) => s.id);
    const settle = def.steps[def.steps.length - 1];
    assert.equal(settle.id, "settle", `settle must be the last step of factory-${name}`);
    assert.ok(steps.indexOf("settle") > steps.indexOf("execute"),
      "settle must run after execute, never in the planning part or at a gate");
    assert.equal(settle.type, "shell");
    assert.equal(settle.continue_on_error, undefined,
      "settle must not carry continue_on_error: it is the run's last chance to fail closed");
  });

  test(`factory-${name}: settle invokes settle-run.sh with --run-status/--checks/--since`, async () => {
    const engine = new WorkflowEngine(tempDir(`settle-args-${name}-`));
    const def = await engine.loadWorkflow(path);
    const run = def.steps[def.steps.length - 1].run;
    assert.match(run, /settle-run\.sh/, "settle must call the factory-runbook skill's settle-run.sh");
    assert.match(run, /--run-status/, "settle must pass --run-status");
    assert.match(run, /--checks/, "settle must pass --checks (REQUIRED by settle-run.sh)");
    assert.match(run, /--since/, "settle must pass --since");
    // These workflows have no checks step: the documented meaning of `none`
    // is exactly this runner. There is no CHECKS_STATUS to map. (Sibling
    // style packs the spawnSync argv without spaces: '--checks','none'.)
    assert.match(run, /--checks','none'/, "no checks step in these workflows -> --checks none");
    // `--since` comes from the engine's own run state, not an invented value.
    assert.match(run, /state\.json/, "settle must read the run's state.json");
    assert.match(run, /created_at/, "settle must read .created_at (the engine writes it)");
    // Fail-closed guards, before settle-run.sh is ever called. The one
    // exception: missing helpers report `skipped` and continue (this file's
    // own shell-step convention, run-branch/publish-spec/run-branch-execute).
    assert.match(run, /ADLC_RUN_ID is not set/);
    assert.match(run, /factory-runbook helpers not installed/);
    assert.match(run, /cannot read .*state\.json|state\.json has no \.created_at/);
  });

  // Regression (factory-review Important 1 on adlc-workspace#467): the
  // engine's ShellStep executes `run` through node's `exec` with no shell
  // override — /bin/sh on Unix, cmd.exe on Windows — and cmd.exe does not
  // parse heredocs, so a heredoc body fails the runner at settle on Windows.
  // The behaviour tests below pipe the script through `sh -c` directly and
  // the engine end-to-end test skips on win32, so neither can catch this;
  // pin the sibling steps' cmd.exe-safe `node -e` one-liner form instead.
  test(`factory-${name}: settle run body is a cmd.exe-safe node -e one-liner`, async () => {
    const engine = new WorkflowEngine(tempDir(`settle-oneliner-${name}-`));
    const def = await engine.loadWorkflow(path);
    const run = def.steps[def.steps.length - 1].run;
    assert.doesNotMatch(run, /<</, "settle must not use a heredoc: cmd.exe cannot parse it");
    assert.match(run, /^node -e/, "settle must be a node -e one-liner, like run-branch/publish-spec/run-branch-execute");
    assert.doesNotMatch(run, /%/, "no cmd.exe % metacharacter outside the quoted argument");
  });
}

// ── Behaviour: run the real settle script from the supervised YAML ─────────

async function loadSettleRun() {
  const engine = new WorkflowEngine(tempDir("settle-behaviour-load-"));
  const def = await engine.loadWorkflow(WORKFLOWS.supervised);
  return def.steps[def.steps.length - 1].run;
}

function behaviourDir() {
  const dir = tempDir("settle-behaviour-");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function stubSettleRun(dir, { exit = 0 } = {}) {
  const helperDir = join(dir, ".agents", "skills", "factory-runbook", "scripts", "bash");
  mkdirSync(helperDir, { recursive: true });
  writeFileSync(
    join(helperDir, "settle-run.sh"),
    `#!/usr/bin/env bash\nprintf '%s\\n' "settle-run $*" >> "$SETTLE_CALLS"\nexit ${exit}\n`,
  );
}

function writeState(dir, runId, state) {
  const runsDir = join(dir, ".adlc", "workflows", "runs", runId);
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(join(runsDir, "state.json"), JSON.stringify(state));
}

async function runSettle(dir, env = {}) {
  const run = await loadSettleRun();
  return execFileSync("sh", ["-c", run], {
    cwd: dir,
    env: { ...process.env, SETTLE_CALLS: join(dir, "calls.log"), ...env },
    encoding: "utf-8",
  });
}

test("settle behaviour: green run calls settle-run.sh with the engine's run id, checks none and state created_at", async () => {
  const dir = behaviourDir();
  stubSettleRun(dir);
  const created = "2026-12-26T10:30:00.000Z";
  writeState(dir, "run1", { run_id: "run1", status: "running", created_at: created });
  await runSettle(dir, { ADLC_RUN_ID: "run1" });
  const calls = existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf-8") : "";
  assert.match(calls, /--run-status succeeded/);
  assert.match(calls, /--checks none/);
  assert.match(calls, new RegExp(`--since ${created.replace(/[.]/g, "\\.")}`));
});

test("settle behaviour: missing state.json exits 1 before settle-run.sh is called", async () => {
  const dir = behaviourDir();
  stubSettleRun(dir);
  await assert.rejects(
    () => runSettle(dir, { ADLC_RUN_ID: "run1" }),
    /cannot read .*state\.json/,
  );
  assert.equal(existsSync(join(dir, "calls.log")), false, "settle-run.sh must not be called");
});

test("settle behaviour: state.json without created_at exits 1 before settle-run.sh is called", async () => {
  const dir = behaviourDir();
  stubSettleRun(dir);
  writeState(dir, "run1", { run_id: "run1", status: "running" });
  await assert.rejects(
    () => runSettle(dir, { ADLC_RUN_ID: "run1" }),
    /state\.json has no \.created_at/,
  );
  assert.equal(existsSync(join(dir, "calls.log")), false, "settle-run.sh must not be called");
});

test("settle behaviour: missing ADLC_RUN_ID exits 1 before settle-run.sh is called", async () => {
  const dir = behaviourDir();
  stubSettleRun(dir);
  writeState(dir, "run1", { run_id: "run1", created_at: "2026-12-26T10:30:00.000Z" });
  const env = { ...process.env, SETTLE_CALLS: join(dir, "calls.log") };
  delete env.ADLC_RUN_ID;
  const run = await loadSettleRun();
  let err = null;
  try {
    execFileSync("sh", ["-c", run], { cwd: dir, env, encoding: "utf-8" });
  } catch (e) {
    err = e;
  }
  assert.ok(err, "settle must exit non-zero without ADLC_RUN_ID");
  assert.match(String(err.stderr), /ADLC_RUN_ID is not set/);
  assert.equal(existsSync(join(dir, "calls.log")), false, "settle-run.sh must not be called");
});

test("settle behaviour: missing settle-run.sh reports skipped and exits 0 (house skip-and-report)", async () => {
  const dir = behaviourDir();
  writeState(dir, "run1", { run_id: "run1", created_at: "2026-12-26T10:30:00.000Z" });
  // Without ADLC_STEP_OUTPUT (raw lane run) the skip is reported on the streams only.
  const run = await loadSettleRun();
  let err = null;
  try {
    execFileSync("sh", ["-c", run], { cwd: dir, env: { ...process.env, ADLC_RUN_ID: "run1" }, encoding: "utf-8" });
  } catch (e) {
    err = e;
  }
  assert.equal(err, null, "a project without the helpers must not fail the run");
  assert.equal(existsSync(join(dir, "calls.log")), false, "settle-run.sh must not be called");
});

test("settle behaviour: settle-run.sh exiting non-zero fails the step", async () => {
  const dir = behaviourDir();
  stubSettleRun(dir, { exit: 1 });
  writeState(dir, "run1", { run_id: "run1", created_at: "2026-12-26T10:30:00.000Z" });
  await assert.rejects(() => runSettle(dir, { ADLC_RUN_ID: "run1" }), /settle-run\.sh exited 1/);
});

// ── Integration: the engine runs settle as the run's last step ─────────────

test("autonomous run: engine executes settle after execute and the run completes", { skip: process.platform === "win32" }, async () => {
  const bin = tempDir("settle-fake-agent-bin-");
  writeFileSync(join(bin, "opencode"), `#!${process.execPath}\nif (process.env.ADLC_STEP_OUTPUT) {\n  const fs = require("fs"), path = require("path");\n  fs.mkdirSync(path.dirname(process.env.ADLC_STEP_OUTPUT), { recursive: true });\n  fs.writeFileSync(process.env.ADLC_STEP_OUTPUT, JSON.stringify({ mr_url: "https://gl.test/g/p/-/merge_requests/1", conclusion: "done" }));\n}\nprocess.exit(0);\n`);
  const { chmodSync } = await import("node:fs");
  chmodSync(join(bin, "opencode"), 0o755);
  const dir = tempDir("settle-int-");
  const calls = join(dir, "calls.log");
  const helperDir = join(dir, ".agents", "skills", "factory-runbook", "scripts", "bash");
  mkdirSync(helperDir, { recursive: true });
  writeFileSync(
    join(helperDir, "settle-run.sh"),
    `#!/usr/bin/env bash\nprintf '%s\\n' "settle-run $*" >> "${calls}"\nexit 0\n`,
  );
  mkdirSync(join(dir, ".adlc"), { recursive: true });
  writeFileSync(join(dir, ".adlc", "init-options.json"), JSON.stringify({ agent: "opencode" }));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base"], { cwd: dir });

  const engine = new WorkflowEngine(dir);
  const savedPath = process.env.PATH;
  let state;
  try {
    process.env.PATH = `${bin}:${savedPath}`;
    state = await engine.execute(await engine.loadWorkflow(WORKFLOWS.autonomous), { issue_ref: "g/p#12" }, "settle-int", STEP_REGISTRY);
  } finally {
    process.env.PATH = savedPath;
  }
  if (state.status !== RunStatus.COMPLETED) {
    console.error("DEBUG run status:", state.status, "error:", state.error);
    console.error("DEBUG steps:", JSON.stringify(Object.fromEntries(Object.entries(state.stepResults).map(([k, v]) => [k, { status: v.status, error: (v.error || "").slice(0, 300) }])), null, 1));
  }
  assert.equal(state.status, RunStatus.COMPLETED);
  const ids = Object.keys(state.stepResults);
  assert.ok(ids.indexOf("settle") > ids.indexOf("execute"), "settle must record after execute");
  assert.equal(state.stepResults.settle.status, "completed");
  const since = state.createdAt;
  const recorded = readFileSync(calls, "utf-8");
  assert.match(recorded, /--run-status succeeded --checks none --since /);
  assert.ok(recorded.includes(`--since ${since}`), "settle must pass the run's own created_at");
});

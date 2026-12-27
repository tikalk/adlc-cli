// Phase 1 — trace bundle v1 (ADR-490), fed by existing engine/run-log events.
//
// Contract pinned here:
//   AC-T1  run start creates trace/manifest.json, trace/events.jsonl and
//          trace/artifacts.json with a valid manifest.
//   AC-T2  transitions append ADR-362 envelopes with ADR-364 canonical types
//          and the original event name under payload.adlc.
//   AC-T3  secrets never reach events.jsonl or manifest.json.
//   AC-T4  retention is fail-closed: failed runs keep full events, successful
//          runs keep only the manifest unless a sampling policy says otherwise.
//   AC-T5  artifacts.json is content-addressed and validates.
//   AC-T6  trace files travel in the run ref (park/restore).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { WorkflowEngine, RunStatus } from "../src/workflow/engine.mjs";
import { StepContext } from "../src/workflow/base.mjs";
import { STEP_REGISTRY } from "../src/workflow/registry.mjs";
import { stateStart, stateAdvance, statePause } from "../src/workflow/state.mjs";
import { parkRun, restoreRun } from "../src/workflow/refs.mjs";
import {
  TRACE_SCHEMA_VERSION,
  appendTraceEvent,
  recordArtifact,
  tracePaths,
  truncateLog,
  captureStepLog,
  stepLogMaxBytes,
  transcriptPaths,
} from "../src/workflow/trace.mjs";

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

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
}

function write(dir, rel, content) {
  const abs = join(dir, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf-8");
}

function configure(dir) {
  git(dir, "config", "user.email", "t@t.local");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "commit.gpgsign", "false");
}

function commitAll(dir, msg) {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", msg);
  return git(dir, "rev-parse", "HEAD");
}

function repo({ remote = false } = {}) {
  const dir = tempDir("trace-repo-");
  git(dir, "init", "-q", "-b", "main");
  configure(dir);
  write(dir, ".gitignore", ".adlc/workflows/\n");
  write(dir, "README.md", "base\n");
  write(dir, "skills-lock.json", JSON.stringify({ skills: [] }) + "\n");
  write(dir, ".mcp.json", JSON.stringify({ mcpServers: {} }) + "\n");
  commitAll(dir, "base");
  let bare = null;
  if (remote) {
    bare = tempDir("trace-bare-");
    git(bare, "init", "-q", "--bare", "-b", "main");
    git(dir, "remote", "add", "origin", bare);
    git(dir, "push", "-q", "origin", "main");
  }
  return { dir, bare };
}

function cloneOf(bare) {
  const b = join(tempDir("trace-clone-"), "b");
  execFileSync("git", ["clone", "-q", bare, b]);
  configure(b);
  return b;
}

function workflowFile({ gate = false } = {}) {
  const path = join(tempDir("trace-wf-"), "workflow.yml");
  const gateStep = gate
    ? `  - id: approve
    type: gate
    message: "Approve?"
    options: [approve, reject]
    on_reject: abort
    verdict_input: verdict
`
    : "";
  writeFileSync(path, `schema_version: "1.0"
workflow:
  id: trace-wf
  name: Trace
  version: "1.0.0"
inputs:
  verdict: {type: string, enum: ["", approve, reject]}
  issue_ref: {type: string, default: ""}
steps:
  - id: one
    type: shell
    run: "echo one"
${gateStep}  - id: two
    type: shell
    run: "echo two"
`, "utf-8");
  return path;
}

function runDir(dir, runId) {
  return join(dir, ".adlc", "workflows", "runs", runId);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf-8"));
}

function readEvents(runDirAbs) {
  const path = tracePaths(runDirAbs).events;
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function withEnv(name, value, fn) {
  const prev = process.env[name];
  process.env[name] = String(value);
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

// ── AC-T1: run start creates the bundle ───────────────────────────────────

test("AC-T1: stateStart creates a valid trace manifest, events file and artifacts file", async () => {
  const { dir } = repo();
  const state = await stateStart({
    projectRoot: dir,
    workflowSource: workflowFile(),
    runId: "t1",
    inputs: { issue_ref: "issue-1" },
  });
  const rd = runDir(dir, "t1");
  const paths = tracePaths(rd);
  assert.ok(existsSync(paths.manifest), "manifest.json must exist");
  assert.ok(existsSync(paths.events), "events.jsonl must exist");
  assert.ok(existsSync(paths.artifacts), "artifacts.json must exist");

  const manifest = readJson(paths.manifest);
  assert.equal(manifest.schema_version, TRACE_SCHEMA_VERSION);
  assert.equal(manifest.run_id, "t1");
  assert.equal(manifest.workflow_id, state.workflowId);
  assert.equal(manifest.outcome, "running");
  assert.equal(manifest.retention_class, "pending");
  assert.equal(manifest.issue_ref, "issue-1");
  assert.match(manifest.config.skill_lock_hash, /^[0-9a-f]{64}$/);
  assert.match(manifest.config.mcp_config_hash, /^[0-9a-f]{64}$/);

  const artifacts = readJson(paths.artifacts);
  assert.equal(artifacts.schema_version, TRACE_SCHEMA_VERSION);
  assert.deepEqual(artifacts.artifacts, []);

  const events = readEvents(rd);
  assert.ok(events.length >= 1, "run_started must be recorded");
  assert.equal(events[0].payload.adlc.event, "run_started");
});

// ── AC-T2: ADR-362 envelopes with canonical types ────────────────────────

test("AC-T2: transitions append ADR-362 envelopes with canonical ADR-364 types", async () => {
  const { dir } = repo();
  await stateStart({ projectRoot: dir, workflowSource: workflowFile(), runId: "t2" });
  await stateAdvance({ projectRoot: dir, runId: "t2", stepId: "one", status: "failed", error: "boom" });

  const rd = runDir(dir, "t2");
  const events = readEvents(rd);
  const canonical = new Set(["message", "tool", "permission_request", "error", "complete", "log"]);
  for (const event of events) {
    assert.equal(event.schema_version, 1, "envelope schema_version");
    assert.equal(typeof event.agent_id, "string");
    assert.ok(event.agent_id.length > 0, "agent_id must be present");
    assert.ok(!Number.isNaN(Date.parse(event.ts)), "ts must parse");
    assert.ok(canonical.has(event.type), `canonical type, got ${event.type}`);
    assert.equal(typeof event.payload, "object");
    assert.equal(typeof event.payload.adlc.event, "string");
  }
  assert.ok(events.some((e) => e.payload.adlc.event === "step_advanced" && e.type === "log"));
  assert.ok(events.some((e) => e.payload.adlc.event === "run_failed" && e.type === "error"));

  // Mapping of gate and completion names is stable.
  const synthetic = join(tempDir("trace-map-"), "run");
  mkdirSync(synthetic, { recursive: true });
  appendTraceEvent(synthetic, { event: "gate_paused", step_id: "g" });
  appendTraceEvent(synthetic, { event: "workflow_finished", status: "completed" });
  const mapped = readEvents(synthetic);
  assert.equal(mapped[0].type, "permission_request");
  assert.equal(mapped[1].type, "complete");
});

test("AC-T2: a completed engine run ends with a complete event when retained", async () => {
  const { dir } = repo();
  await withEnv("ADLC_TRACE_SUCCESS_SAMPLE_RATE", 1, async () => {
    const engine = new WorkflowEngine(dir);
    const state = await engine.execute(engine.loadWorkflow(workflowFile()), {}, "t2-engine", STEP_REGISTRY);
    assert.equal(state.status, RunStatus.COMPLETED);
    const events = readEvents(runDir(dir, "t2-engine"));
    assert.ok(events.length > 0);
    assert.equal(events.at(-1).type, "complete");
    assert.equal(events.at(-1).payload.adlc.event, "run_completed");
  });
});

// ── AC-T3: secrets never reach the trace ─────────────────────────────────

test("AC-T3: secrets in logs, step output and issue_ref are masked in the trace", async () => {
  const SECRET = "supersecrettracevalue123";
  const { dir } = repo();
  const prev = process.env.TRACE_TEST_TOKEN;
  process.env.TRACE_TEST_TOKEN = SECRET;
  try {
    const state = await stateStart({
      projectRoot: dir,
      workflowSource: workflowFile(),
      runId: "t3",
      inputs: { issue_ref: `https://bot:${SECRET}@example.test/issue/3` },
    });
    const rd = runDir(dir, "t3");
    await state.appendLog({ event: "leak", note: `token ${SECRET}` });
    await stateAdvance({
      projectRoot: dir,
      runId: "t3",
      stepId: "one",
      status: "failed",
      output: { stdout: `printed ${SECRET}` },
      error: `failed with ${SECRET}`,
    });

    // Trace files are capture-redacted; other run files are machine-local and
    // are redacted at park by redactRunDir (ADR-478).
    for (const rel of ["trace/events.jsonl", "trace/manifest.json"]) {
      const text = readFileSync(join(rd, rel), "utf-8");
      assert.ok(!text.includes(SECRET), `${rel} must not contain the secret`);
    }
    const eventsText = readFileSync(tracePaths(rd).events, "utf-8");
    assert.ok(eventsText.includes("***"), "events must carry the mask");
    const manifest = readJson(tracePaths(rd).manifest);
    assert.ok(!manifest.issue_ref.includes(SECRET));
    assert.ok(manifest.issue_ref.includes("***"));
  } finally {
    if (prev === undefined) delete process.env.TRACE_TEST_TOKEN;
    else process.env.TRACE_TEST_TOKEN = prev;
  }
});

// ── AC-T4: fail-closed retention ─────────────────────────────────────────

test("AC-T4: a failed run keeps full events and marks retention full", async () => {
  const { dir } = repo();
  await stateStart({ projectRoot: dir, workflowSource: workflowFile(), runId: "t4-fail" });
  await stateAdvance({ projectRoot: dir, runId: "t4-fail", stepId: "one", status: "failed", error: "boom" });
  const rd = runDir(dir, "t4-fail");
  assert.ok(existsSync(tracePaths(rd).events), "failed run keeps events");
  const manifest = readJson(tracePaths(rd).manifest);
  assert.equal(manifest.outcome, "failed");
  assert.equal(manifest.retention_class, "full");
  assert.ok(manifest.finished_at);
});

test("AC-T4: a completed run keeps only the manifest under the default policy", async () => {
  const { dir } = repo();
  await stateStart({ projectRoot: dir, workflowSource: workflowFile(), runId: "t4-default" });
  await stateAdvance({ projectRoot: dir, runId: "t4-default", stepId: "one", status: "completed" });
  await stateAdvance({ projectRoot: dir, runId: "t4-default", stepId: "two", status: "completed" });
  const rd = runDir(dir, "t4-default");
  const manifest = readJson(tracePaths(rd).manifest);
  assert.equal(manifest.outcome, "completed");
  assert.equal(manifest.retention_class, "manifest-only");
  assert.ok(!existsSync(tracePaths(rd).events), "successful events are pruned by default");
  assert.ok(existsSync(tracePaths(rd).manifest), "manifest is never pruned");
});

test("AC-T4: an explicit sample rate retains successful events", async () => {
  const { dir } = repo();
  await withEnv("ADLC_TRACE_SUCCESS_SAMPLE_RATE", 1, async () => {
    await stateStart({ projectRoot: dir, workflowSource: workflowFile(), runId: "t4-sample" });
    await stateAdvance({ projectRoot: dir, runId: "t4-sample", stepId: "one", status: "completed" });
    await stateAdvance({ projectRoot: dir, runId: "t4-sample", stepId: "two", status: "completed" });
  });
  const rd = runDir(dir, "t4-sample");
  const manifest = readJson(tracePaths(rd).manifest);
  assert.equal(manifest.retention_class, "full-sampled");
  assert.ok(existsSync(tracePaths(rd).events), "sampled success keeps events");
});

// ── AC-T5: content-addressed artifacts ───────────────────────────────────

test("AC-T5: recordArtifact appends a content-addressed entry and rejects a bad hash", async () => {
  const { dir } = repo();
  await stateStart({ projectRoot: dir, workflowSource: workflowFile(), runId: "t5" });
  const rd = runDir(dir, "t5");
  write(rd, "evidence/report.txt", "hello trace\n");
  const expected = createHash("sha256").update("hello trace\n").digest("hex");

  recordArtifact(rd, {
    path: "evidence/report.txt",
    media_type: "text/plain",
    storage_uri: "run://evidence/report.txt",
    retention_class: "full",
    sensitivity: "internal",
    producing_event: "evt-1",
  });

  const artifacts = readJson(tracePaths(rd).artifacts);
  assert.equal(artifacts.artifacts.length, 1);
  const entry = artifacts.artifacts[0];
  assert.equal(entry.content_sha256, expected);
  assert.equal(entry.size, Buffer.byteLength("hello trace\n"));
  assert.equal(entry.media_type, "text/plain");
  assert.equal(entry.sensitivity, "internal");

  assert.throws(() => {
    recordArtifact(rd, {
      content_sha256: "not-a-hash",
      media_type: "text/plain",
      size: 1,
      storage_uri: "run://x",
      retention_class: "full",
      sensitivity: "internal",
      producing_event: "evt-2",
    });
  }, /sha256/i);
});

// ── AC-T6: trace files travel in the run ref ─────────────────────────────

test("AC-T6: park/restore carries trace files into a second clone", async () => {
  const { dir, bare } = repo({ remote: true });
  await stateStart({ projectRoot: dir, workflowSource: workflowFile({ gate: true }), runId: "t6" });
  await stateAdvance({ projectRoot: dir, runId: "t6", stepId: "one", status: "completed" });
  await statePause({ projectRoot: dir, runId: "t6", stepId: "approve" });

  const handle = join(tempDir("trace-handle-"), "handle.json");
  writeFileSync(handle, JSON.stringify({ channel: "C1", thread_ts: "1.0" }), "utf-8");
  parkRun(dir, "t6", { handleFile: handle, remote: "origin" });

  const tree = git(bare, "ls-tree", "-r", "--name-only", "refs/factory-runs/t6").split("\n").filter(Boolean);
  for (const rel of ["trace/manifest.json", "trace/events.jsonl", "trace/artifacts.json"]) {
    assert.ok(tree.includes(rel), `${rel} must be in the ref (tree: ${tree.join(", ")})`);
  }

  const b = cloneOf(bare);
  restoreRun(b, "t6", { remote: "origin" });
  const restored = runDir(b, "t6");
  const manifest = readJson(tracePaths(restored).manifest);
  assert.equal(manifest.run_id, "t6");
  assert.equal(manifest.outcome, "paused");
  assert.ok(existsSync(tracePaths(restored).events), "paused run keeps events");

  const engine = new WorkflowEngine(b);
  const state = await engine.resume("t6", { verdict: "approve" }, STEP_REGISTRY);
  assert.equal(state.status, RunStatus.COMPLETED);
  assert.ok(existsSync(tracePaths(restored).manifest), "restored run keeps its manifest");
});

// ── I-1 (review pr-83): mid-run syncs keep the event stream off the remote ─
//
// ADR-490 retention is decided only at finalize. While the run is still
// executing, its event stream must not reach the remote — a run that later
// completes (and is pruned to manifest-only) would otherwise already have
// uploaded the full events.jsonl blobs to the remote object store. Paused
// runs ship the stream (cross-session resume needs continuity, AC-T6) and
// terminal pushes ship the tree per retention class.

test("I-1: mid-run syncs exclude trace/events.jsonl; paused and terminal pushes ship it per retention", async () => {
  const { dir, bare } = repo({ remote: true });
  await withEnv("ADLC_WORKFLOW_PUSH_INTERVAL", "0", async () => {
    const treeOf = (runId) =>
      git(bare, "ls-tree", "-r", "--name-only", `refs/factory-runs/${runId}`).split("\n").filter(Boolean);

    // Mid-run (status running): identity and artifact index travel, the
    // event stream does not.
    await stateStart({ projectRoot: dir, workflowSource: workflowFile(), runId: "i1-run" });
    const midTree = treeOf("i1-run");
    assert.ok(!midTree.includes("trace/events.jsonl"), `mid-run push must not ship events.jsonl (tree: ${midTree.join(", ")})`);
    assert.ok(midTree.includes("trace/manifest.json"), "manifest still travels mid-run");
    assert.ok(midTree.includes("trace/artifacts.json"), "artifact index still travels mid-run");
    assert.ok(existsSync(join(runDir(dir, "i1-run"), "trace", "events.jsonl")), "the local stream keeps recording");

    // Paused (park semantics, AC-T6): the stream ships so a restored run
    // keeps its pre-pause events.
    await statePause({ projectRoot: dir, runId: "i1-run", stepId: "two" });
    const pausedTree = treeOf("i1-run");
    assert.ok(pausedTree.includes("trace/events.jsonl"), `paused push must ship events.jsonl (tree: ${pausedTree.join(", ")})`);

    // Terminal failed (retention full): the stream ships.
    await stateStart({ projectRoot: dir, workflowSource: workflowFile(), runId: "i1-fail" });
    await stateAdvance({ projectRoot: dir, runId: "i1-fail", stepId: "one", status: "failed", error: "boom" });
    const failedTree = treeOf("i1-fail");
    assert.ok(failedTree.includes("trace/events.jsonl"), `terminal failed push must ship events.jsonl (tree: ${failedTree.join(", ")})`);

    // Terminal completed with default sampling (manifest-only): the pruned
    // stream never reaches the remote, the manifest does.
    await stateStart({ projectRoot: dir, workflowSource: workflowFile(), runId: "i1-done" });
    await stateAdvance({ projectRoot: dir, runId: "i1-done", stepId: "one", status: "completed" });
    await stateAdvance({ projectRoot: dir, runId: "i1-done", stepId: "two", status: "completed" });
    const doneTree = treeOf("i1-done");
    assert.ok(!doneTree.includes("trace/events.jsonl"), `pruned successful run must not ship events.jsonl (tree: ${doneTree.join(", ")})`);
    assert.ok(doneTree.includes("trace/manifest.json"), "manifest-only run still ships its manifest");
  });
});

// ── I-2 (review pr-83): manifest head_sha records the post-step revision ────
//
// ADR-490 replay identity: the manifest must carry the revision the run
// actually ended on, not only the one it started from.

test("I-2: finalize refreshes manifest head_sha when steps moved the repo HEAD", async () => {
  const { dir } = repo();
  const startSha = git(dir, "rev-parse", "HEAD");
  await stateStart({ projectRoot: dir, workflowSource: workflowFile(), runId: "i2-sha" });

  const before = readJson(tracePaths(runDir(dir, "i2-sha")).manifest);
  assert.equal(before.repository.head_sha, startSha, "run-start manifest records the start HEAD");

  // Steps moved the repo HEAD after the run started.
  write(dir, "step-work.txt", "moved head\n");
  commitAll(dir, "step work");
  const movedSha = git(dir, "rev-parse", "HEAD");
  assert.notEqual(movedSha, startSha);

  await stateAdvance({ projectRoot: dir, runId: "i2-sha", stepId: "one", status: "failed", error: "boom" });
  const after = readJson(tracePaths(runDir(dir, "i2-sha")).manifest);
  assert.equal(after.repository.head_sha, movedSha, "finalize must record the post-step revision");
  assert.equal(after.repository.run_start_sha, startSha, "run_start_sha keeps the run-start revision");
});

// ── M25 G1 transcript producer contract (RED: producer missing) ──────────

test("126-H1: mem sampler mirrors rows to stderr so a killed pod keeps them", async () => {
  const { startMemSampler } = await import("../src/workflow/trace.mjs");
  const dir = tempDir("126h1-");
  const runDirPath = runDir(dir, "h1");
  mkdirSync(runDirPath, { recursive: true });
  const errLines = [];
  const origErr = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => { errLines.push(String(chunk)); return true; };
  try {
    const stop = startMemSampler(runDirPath, "stepH", { intervalMs: 10, read: () => ({ containerMb: 7500, agentRssMb: 60 }) });
    await new Promise((r) => setTimeout(r, 35));
    await stop();
  } finally {
    process.stderr.write = origErr;
  }
  const memLines = errLines.filter((l) => l.includes("mem-sample"));
  assert.ok(memLines.length >= 1, "expected at least one stderr mem row, got: " + JSON.stringify(errLines.slice(0, 3)));
  const row = JSON.parse(memLines[0].replace(/^.*mem-sample\] /, ""));
  assert.equal(row.containerMb, 7500);
  assert.ok(typeof row.t === "string");
});

test("126-H1: event tee mirrors lines to stderr so a killed pod keeps them", async () => {
  const { startEventTee } = await import("../src/workflow/trace.mjs");
  const dir = tempDir("126h1e-");
  const runDirPath = runDir(dir, "h1e");
  mkdirSync(runDirPath, { recursive: true });
  const errLines = [];
  const origErr = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => { errLines.push(String(chunk)); return true; };
  let tee;
  try {
    tee = startEventTee(runDirPath, "stepE");
    tee("agent did burst-thing");
  } finally {
    if (tee) await tee.close();
    process.stderr.write = origErr;
  }
  const evLines = errLines.filter((l) => l.includes("agent-event"));
  assert.equal(evLines.length, 1);
  const row = JSON.parse(evLines[0].replace(/^.*agent-event\] /, ""));
  assert.equal(row.line, "agent did burst-thing");
});

test("126-H2: sampler reads the agent child RSS, not adlc-cli's own", async () => {
  // RED: defaultMemRead uses process.memoryUsage().rss (ours, ~80Mi during a
  // 6Gi agent burst) — the row must name the spawned agent process instead.
  const { startMemSampler, memPaths, readAgentRssMb } = await import("../src/workflow/trace.mjs");
  assert.equal(readAgentRssMb(987654321), null, "dead pid yields null, never throws");
  assert.equal(readAgentRssMb(-1), null, "bad pid yields null, never throws");
  const selfMb = readAgentRssMb(process.pid);
  if (selfMb !== null) {
    // /proc present: reading our own pid must match our own RSS closely.
    const ownMb = Math.round(process.memoryUsage().rss / 1048576);
    assert.ok(Math.abs(selfMb - ownMb) <= 10, `pid read ${selfMb} vs own ${ownMb}`);
  }
  // Wiring: a sampler bound to a dead pid falls back to own RSS, never null.
  const dir = tempDir("126h2-");
  const runDirPath = runDir(dir, "h2");
  mkdirSync(runDirPath, { recursive: true });
  const stop = startMemSampler(runDirPath, "stepH", { intervalMs: 10, agentPid: 987654321 });
  await new Promise((r) => setTimeout(r, 35));
  await stop();
  const rows = readFileSync(memPaths(runDirPath, "stepH").memJsonl, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(rows.length >= 1);
  assert.ok(typeof rows[0].agentRssMb === "number", "fallback keeps a number, got " + JSON.stringify(rows[0]));
});

test("126-H3: agent-step event tee redacts with the full spawn env", { skip: process.platform === "win32" }, async () => {
  // RED: onLine redacts with runEnv only (~7 ADLC_* vars); a password in the
  // agent's full env lands cleartext in the indexed events leg. Shell steps
  // already redact with {...process.env, ...env} — agent steps must match.
  const secret = "hunter2-secret-value-9";
  const bin = tempDir("126h3-bin-");
  const script = join(bin, "opencode");
  writeFileSync(script, `#!${process.execPath}\nconsole.log("leaked: ${secret}");\nconsole.log(JSON.stringify({type:"text",text:"done"}));\n`);
  chmodSync(script, 0o755);
  const dir = tempDir("126h3-repo-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  const wfPath = join(tempDir("126h3-wf-"), "workflow.yml");
  writeFileSync(wfPath, `schema_version: "1.0"\nworkflow:\n  id: h3-wf\n  name: H3\n  version: "1.0.0"\n  integration: opencode\nsteps:\n  - id: work\n    type: command\n    command: factory-product\n`, "utf-8");
  const prevPath = process.env.PATH;
  const prevSecret = process.env.H3_TEST_PASSWORD;
  process.env.PATH = `${bin}:${prevPath}`;
  process.env.H3_TEST_PASSWORD = secret;
  try {
    const engine = new WorkflowEngine(dir);
    await engine.execute(engine.loadWorkflow(wfPath), {}, "h3run", STEP_REGISTRY);
  } finally {
    process.env.PATH = prevPath;
    if (prevSecret === undefined) delete process.env.H3_TEST_PASSWORD;
    else process.env.H3_TEST_PASSWORD = prevSecret;
  }
  const { memPaths } = await import("../src/workflow/trace.mjs");
  const evPath = memPaths(runDir(dir, "h3run"), "work").eventsJsonl;
  assert.ok(existsSync(evPath), "wiring: engine run writes the events leg");
  const body = readFileSync(evPath, "utf-8");
  assert.ok(!body.includes(secret), "secret must not land cleartext in the events leg");
});

test("299: mem file counts toward the ref cap (no silent budget breach)", async () => {
  // RED: transcriptBytesUsed ignores .mem.jsonl, so a bursting step could
  // push mem rows past the 20MB ref budget without tripping trimmed.
  const { startMemSampler, memPaths, transcriptPaths } = await import("../src/workflow/trace.mjs");
  const dir = tempDir("299-memcap-");
  const runDirPath = runDir(dir, "mcap");
  mkdirSync(runDirPath, { recursive: true });
  // Seed the mem file with a large row, then record a transcript and check
  // the cap logic sees it — via a second recordStepTranscript hitting ref-cap.
  const { recordStepTranscript, initTrace, TRANSCRIPT_MAX_FILE_BYTES, TRANSCRIPT_MAX_REF_BYTES } =
    await import("../src/workflow/trace.mjs");
  initTrace(runDirPath, { state: { runId: "mcap", workflowId: "w", status: "running", projectRoot: dir } });
  const stop = startMemSampler(runDirPath, "stepM", { intervalMs: 10, read: () => ({ containerMb: 1, agentRssMb: 2 }) });
  await new Promise((r) => setTimeout(r, 25));
  await stop();
  // Grow the mem file near the ref cap to prove accounting includes it.
  const big = "x".repeat(TRANSCRIPT_MAX_REF_BYTES + 1024);
  const { appendFileSync } = await import("node:fs");
  appendFileSync(memPaths(runDirPath, "stepM").memJsonl, big + "\n", "utf-8");
  const res = await recordStepTranscript(runDirPath, "stepNext", { stdout: "hello\n" });
  assert.equal(res.skipped, true, "ref cap must trip when mem rows fill the budget");
  assert.equal(res.reason, "ref-cap");
});

test("299: agent step records a live timestamped event line per stdout line", async () => {
  // RED: onLine only accumulates stdout; a killed pod leaves no timestamped
  // mapping of agent-output-by-time for the burst window.
  const { startEventTee, memPaths } = await import("../src/workflow/trace.mjs");
  const dir = tempDir("299-evtee-");
  const runDirPath = runDir(dir, "mev");
  mkdirSync(runDirPath, { recursive: true });
  const tee = startEventTee(runDirPath, "stepE");
  tee("first line");
  tee("second line");
  await tee.close();
  const { readFileSync: rf } = await import("node:fs");
  const rows = rf(memPaths(runDirPath, "stepE").eventsJsonl, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].line, "first line");
  assert.ok(!Number.isNaN(Date.parse(rows[0].t)));
});

test("299: mem sampler default reader writes real rows", async () => {
  const { startMemSampler, memPaths } = await import("../src/workflow/trace.mjs");
  const dir = tempDir("299-memdef-");
  const runDirPath = runDir(dir, "m2");
  mkdirSync(runDirPath, { recursive: true });
  const stop = startMemSampler(runDirPath, "stepD", { intervalMs: 10 });
  await new Promise((r) => setTimeout(r, 35));
  await stop();
  const rows = readFileSync(memPaths(runDirPath, "stepD").memJsonl, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(rows.length >= 1);
  for (const row of rows) {
    assert.ok(!Number.isNaN(Date.parse(row.t)));
    assert.ok(row.agentRssMb === null || typeof row.agentRssMb === "number");
  }
});

test("299: mem sampler writes timestamped container/agent rows", async () => {
  const { startMemSampler, memPaths } = await import("../src/workflow/trace.mjs");
  const dir = tempDir("299-mem-");
  const runDirPath = runDir(dir, "m1");
  mkdirSync(runDirPath, { recursive: true });
  const stop = startMemSampler(runDirPath, "stepM", { intervalMs: 10, read: () => ({ containerMb: 100, agentRssMb: 42 }) });
  await new Promise((r) => setTimeout(r, 45));
  await stop();
  const lines = readFileSync(memPaths(runDirPath, "stepM").memJsonl, "utf-8").trim().split("\n");
  assert.ok(lines.length >= 2, "at least two samples");
  for (const l of lines) {
    const row = JSON.parse(l);
    assert.ok(typeof row.t === "string" && row.containerMb === 100 && row.agentRssMb === 42);
  }
});

test("299: recordStepTranscript indexes mem + events legs when present", async () => {
  const { recordStepTranscript, startMemSampler, startEventTee, memPaths, transcriptPaths, tracePaths } =
    await import("../src/workflow/trace.mjs");
  const dir = tempDir("299-idx-");
  const runDirPath = runDir(dir, "mid");
  mkdirSync(runDirPath, { recursive: true });
  const stop = startMemSampler(runDirPath, "stepI", { intervalMs: 10, read: () => ({ containerMb: 7, agentRssMb: 8 }) });
  const tee = startEventTee(runDirPath, "stepI");
  tee("hello");
  await new Promise((r) => setTimeout(r, 25));
  await stop();
  await tee.close();
  const res = await recordStepTranscript(runDirPath, "stepI", { stdout: "hello\n", sessionDump: async () => [] });
  assert.equal(res.ok, true);
  const doc = readJson(tracePaths(runDirPath).artifacts);
  assert.ok(doc.artifacts.some((a) => a.path === "steps/stepI.mem.jsonl"), "mem leg indexed");
  assert.ok(doc.artifacts.some((a) => a.path === "steps/stepI.events.jsonl"), "events leg indexed");
});

test("G1: recordStepTranscript writes redacted per-step files + git-ref artifacts", async () => {
  const { recordStepTranscript, transcriptPaths } = await import("../src/workflow/trace.mjs");
  const dir = tempDir("g1-transcript-");
  const runDirPath = runDir(dir, "t1");
  mkdirSync(runDirPath, { recursive: true });
  const res = await withEnv("SEEDED_TRANSCRIPT_SECRET", "glpat-SEEDgabriel0011223344", async () =>
    recordStepTranscript(runDirPath, "stepA", {
      stdout: "hello glpat-SEEDgabriel0011223344 world\n",
      sessionDump: async () => [{ role: "assistant", content: "echo glpat-SEEDgabriel0011223344 ok" }],
    }),
  );
  assert.equal(res.ok, true);
  const paths = transcriptPaths(runDirPath, "stepA");
  assert.ok(!readFileSync(paths.stdoutLog, "utf-8").includes("glpat-SEEDgabriel0011223344"), "secret redacted from stdout.log");
  assert.ok(!readFileSync(paths.sessionJsonl, "utf-8").includes("glpat-SEEDgabriel0011223344"), "secret redacted from session.jsonl");
  const doc = readJson(tracePaths(runDirPath).artifacts);
  assert.ok(doc.artifacts.some((a) => a.path === "steps/stepA.stdout.log" && a.storage_uri.startsWith("git-ref://")));
  assert.ok(doc.artifacts.some((a) => a.path === "steps/stepA.session.jsonl" && a.storage_uri.startsWith("git-ref://")));
});

test("G1: producer is fail-soft — dump failure still writes stdout", async () => {
  const { recordStepTranscript, transcriptPaths } = await import("../src/workflow/trace.mjs");
  const dir = tempDir("g1-failsoft-");
  const runDirPath = runDir(dir, "t2");
  mkdirSync(runDirPath, { recursive: true });
  const res = await recordStepTranscript(runDirPath, "stepB", {
    stdout: "partial output\n",
    sessionDump: async () => { throw new Error("db gone"); },
  });
  assert.equal(res.ok, true);
  assert.ok(existsSync(transcriptPaths(runDirPath, "stepB").stdoutLog));
});

test("G1: transcript cap marks trimmed and skips later files without failing run", async () => {
  const { initTrace, finalizeTrace, recordStepTranscript, transcriptPaths, TRANSCRIPT_MAX_FILE_BYTES } =
    await import("../src/workflow/trace.mjs");
  const dir = tempDir("g1-cap-");
  const runDirPath = runDir(dir, "t3");
  mkdirSync(runDirPath, { recursive: true });
  initTrace(runDirPath, { state: { runId: "t3", workflowId: "w", status: "running", projectRoot: dir } });
  const res = await recordStepTranscript(runDirPath, "stepBig", { stdout: "x".repeat(TRANSCRIPT_MAX_FILE_BYTES + 16) });
  assert.equal(res.ok, true);
  assert.equal(res.capped ?? res.skipped, true);
  assert.equal(readJson(tracePaths(runDirPath).manifest).retention_class, "trimmed");
  const res2 = await recordStepTranscript(runDirPath, "stepAfter", { stdout: "small\n" });
  assert.equal(res2.ok, true);
  assert.equal(res2.skipped, true);
  assert.ok(!existsSync(transcriptPaths(runDirPath, "stepAfter").stdoutLog));
});

test("G1: retention keeps full transcripts on failure, manifest-only on unsampled success", async () => {
  const { initTrace, finalizeTrace, recordStepTranscript } = await import("../src/workflow/trace.mjs");
  const dir = tempDir("g1-retain-");
  // Failed run: finalize keeps everything.
  const failRun = runDir(dir, "t4fail");
  mkdirSync(failRun, { recursive: true });
  initTrace(failRun, { state: { runId: "t4fail", workflowId: "w", status: "running", projectRoot: dir } });
  await recordStepTranscript(failRun, "s1", { stdout: "out\n" });
  finalizeTrace(failRun, { status: "failed", projectRoot: dir });
  assert.ok(existsSync(join(failRun, "steps", "s1.stdout.log")), "failed run keeps full transcripts");
  // Completed unsampled run: events prune, transcripts already captured stay.
  const okRun = runDir(dir, "t4ok");
  mkdirSync(okRun, { recursive: true });
  initTrace(okRun, { state: { runId: "t4ok", workflowId: "w", status: "running", projectRoot: dir } });
  await recordStepTranscript(okRun, "s1", { stdout: "out\n" });
  finalizeTrace(okRun, { status: "completed", projectRoot: dir });
  const man = readJson(tracePaths(okRun).manifest);
  assert.equal(man.retention_class, "manifest-only");
  assert.ok(!existsSync(tracePaths(okRun).events), "unsampled success prunes events");
  assert.ok(existsSync(join(okRun, "steps", "s1.stdout.log")), "unsampled success keeps captured transcripts");
});

test("G1: dumpAgentSession scopes the sqlite query by ADLC_AGENT_SESSION_ID", async () => {
  const { dumpAgentSession } = await import("../src/workflow/trace.mjs");
  const calls = [];
  const rows = await dumpAgentSession("sess-9", {
    query: async (dbPath, sessionId) => {
      calls.push([dbPath, sessionId]);
      return [{ type: "assistant", content: [{ type: "text", text: "hi" }] }];
    },
  });
  assert.deepEqual(calls.map((c) => c[1]), ["sess-9"]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, "hi");
});

// ── I1/I2/I3 review fixes (kanfil, PR 123) ────────────────────────────────

test("I1: per-step session id is knowable — captureStepTranscript accepts sessionId", async () => {
  const { captureStepTranscript } = await import("../src/workflow/steps/agent.mjs");
  const dir = tempDir("i1-sessionid-");
  const runDirPath = runDir(dir, "i1run");
  mkdirSync(runDirPath, { recursive: true });
  const seen = [];
  const res = await captureStepTranscript({
    projectRoot: dir,
    runId: "i1run",
    stepId: "s1",
    stdout: "out\n",
    sessionId: "sess-i1-123",
    sessionDump: async (id) => {
      seen.push(id);
      assert.equal(id, "sess-i1-123");
      return [{ text: "real step content" }];
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(seen, ["sess-i1-123"]);
  assert.ok(readFileSync(join(runDirPath, "steps", "s1.session.jsonl"), "utf-8").includes("real step content"));
});

test("I2: finalize-after-trim keeps trimmed under sampling", async () => {
  const { initTrace, finalizeTrace, recordStepTranscript, TRANSCRIPT_MAX_FILE_BYTES } =
    await import("../src/workflow/trace.mjs");
  const dir = tempDir("i2-trim-");
  const runDirPath = runDir(dir, "i2run");
  mkdirSync(runDirPath, { recursive: true });
  initTrace(runDirPath, { state: { runId: "i2run", workflowId: "w", status: "running", projectRoot: dir } });
  await recordStepTranscript(runDirPath, "big", { stdout: "x".repeat(TRANSCRIPT_MAX_FILE_BYTES + 16) });
  assert.equal(readJson(tracePaths(runDirPath).manifest).retention_class, "trimmed");
  finalizeTrace(runDirPath, { status: "completed", projectRoot: dir }, { sampleRate: 1 });
  assert.equal(readJson(tracePaths(runDirPath).manifest).retention_class, "trimmed");
});

test("I3: stdout leg is indexed when the session leg trips the cap", async () => {
  const { recordStepTranscript } = await import("../src/workflow/trace.mjs");
  const dir = tempDir("i3-stdout-index-");
  const runDirPath = runDir(dir, "i3run");
  mkdirSync(runDirPath, { recursive: true });
  await recordStepTranscript(runDirPath, "s1", {
    stdout: "keep me\n",
    sessionDump: async () => [{ text: "y".repeat(6 * 1024 * 1024) }],
  });
  const entries = readJson(tracePaths(runDirPath).artifacts).artifacts;
  assert.ok(entries.some((a) => a.path === "steps/s1.stdout.log"), "stdout leg must be indexed");
  assert.ok(!entries.some((a) => a.path === "steps/s1.session.jsonl"), "capped session leg stays unindexed");
  assert.ok(existsSync(join(runDirPath, "steps", "s1.stdout.log")));
});

test("G1: re-recorded transcript overwrites artifact index entry instead of duplicating", async () => {
  const { recordStepTranscript } = await import("../src/workflow/trace.mjs");
  const dir = tempDir("g1-dedup-");
  const runDirPath = runDir(dir, "t5");
  mkdirSync(runDirPath, { recursive: true });
  await recordStepTranscript(runDirPath, "s1", { stdout: "first\n" });
  await recordStepTranscript(runDirPath, "s1", { stdout: "second\n" });
  const paths_for = tracePaths(runDirPath);
  const entries = readJson(paths_for.artifacts).artifacts.filter(
    (a) => a.path === "steps/s1.stdout.log",
  );
  assert.equal(entries.length, 1);
  assert.equal(readFileSync(join(runDirPath, "steps", "s1.stdout.log"), "utf-8"), "second\n");
});

test("N2: skip/cap paths carry a reason string", async () => {
  const { recordStepTranscript, initTrace, TRANSCRIPT_MAX_FILE_BYTES } =
    await import("../src/workflow/trace.mjs");
  const dir = tempDir("n2-reason-");
  const runDirPath = runDir(dir, "n2run");
  mkdirSync(runDirPath, { recursive: true });
  const r1 = await recordStepTranscript(runDirPath, "s1", { stdout: "x".repeat(TRANSCRIPT_MAX_FILE_BYTES + 8) });
  assert.equal(r1.reason, "stdout-cap");
  initTrace(runDirPath, { state: { runId: "n2run", workflowId: "w", status: "running", projectRoot: dir } });
  const r2 = await recordStepTranscript(runDirPath, "s2", { stdout: "small\n" });
  assert.equal(r2.skipped, true);
  assert.equal(typeof r2.reason, "string");
});

test("empty session leg stays on disk but unindexed (I1 skip-empty)", async () => {
  const { recordStepTranscript, transcriptPaths } = await import("../src/workflow/trace.mjs");
  const dir = tempDir("empty-sess-");
  const runDirPath = runDir(dir, "erun");
  mkdirSync(runDirPath, { recursive: true });
  const res = await recordStepTranscript(runDirPath, "s1", { stdout: "out\n", sessionDump: null });
  assert.equal(res.ok, true);
  assert.equal(res.reason, "empty-session");
  assert.ok(existsSync(join(runDirPath, "steps", "s1.stdout.log")));
  const entries = readJson(tracePaths(runDirPath).artifacts).artifacts;
  assert.ok(entries.some((a) => a.path === "steps/s1.stdout.log"));
  assert.ok(!entries.some((a) => a.path === "steps/s1.session.jsonl"));
});

test("G1: shell step writes a redacted stdout.log through the real step (ADR-548)", async () => {
  // Runs the changed shell.mjs code end to end (emitStepTranscript), not
  // captureStepTranscript directly — a regression in the step wiring must
  // fail here, and the secret must never reach the file in the clear.
  const { ShellStep } = await import("../src/workflow/steps/shell.mjs");
  const { StepContext, StepStatus } = await import("../src/workflow/base.mjs");
  const dir = tempDir("g1-shell-exec-");
  const runId = "run-shell-exec";
  const runDirPath = runDir(dir, runId);
  mkdirSync(runDirPath, { recursive: true });
  const secret = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
  try {
    const result = await new ShellStep().execute(
      { id: "compile", run: `node -e "process.stdout.write('token=${secret}')"` },
      new StepContext({ projectRoot: dir, runId }),
    );
    assert.equal(result.status, StepStatus.COMPLETED, result.error ?? "");
    const logPath = join(runDirPath, "steps", "compile.stdout.log");
    assert.ok(existsSync(logPath), "shell step wrote steps/<id>.stdout.log");
    const body = readFileSync(logPath, "utf-8");
    assert.ok(body.includes("***"), "secret masked in the transcript");
    assert.ok(!body.includes(secret), "raw secret never lands in the file");
    const entries = readJson(tracePaths(runDirPath).artifacts).artifacts;
    assert.ok(entries.some((a) => a.path === "steps/compile.stdout.log"), "indexed in artifacts.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G1: agent step with a stub runner writes the redacted transcript files end to end", async () => {
  // Through PromptStep → runAgentStep → runTask with a stub profile: covers
  // the changed agent.mjs wiring (session-id gating, tee, post-step capture)
  // the way a real step runs, not via direct captureStepTranscript calls.
  const { RUN_PROFILES } = await import("../src/registry.mjs");
  RUN_PROFILES["stub-trace-agent"] = {
    binary: process.execPath,
    args: ["-e", "process.stdout.write('line-one ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456\\nline-two\\n')"],
    promptPosition: "none",
  };
  const dir = tempDir("g1-agent-exec-");
  const runId = "run-agent-exec";
  const runDirPath = runDir(dir, runId);
  mkdirSync(runDirPath, { recursive: true });
  const secret = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
  try {
    const { PromptStep } = await import("../src/workflow/steps/agent.mjs");
    const { StepContext, StepStatus } = await import("../src/workflow/base.mjs");
    const result = await new PromptStep().execute(
      { id: "s1", prompt: "hello" },
      new StepContext({ projectRoot: dir, runId, defaultIntegration: "stub-trace-agent" }),
    );
    assert.equal(result.status, StepStatus.COMPLETED, result.error ?? "");
    assert.ok(result.output.stdout.includes("line-two"), "stub output collected");
    const logPath = join(runDirPath, "steps", "s1.stdout.log");
    assert.ok(existsSync(logPath), "agent step wrote steps/<id>.stdout.log");
    const body = readFileSync(logPath, "utf-8");
    assert.ok(body.includes("***"), "secret masked in the transcript");
    assert.ok(!body.includes(secret), "raw secret never lands in the file");
    const entries = readJson(tracePaths(runDirPath).artifacts).artifacts;
    assert.ok(entries.some((a) => a.path === "steps/s1.stdout.log"), "indexed in artifacts.json");
    // The stub has no session database — no session leg may be indexed.
    assert.ok(!entries.some((a) => a.path === "steps/s1.session.jsonl"), "no phantom session leg");
  } finally {
    delete RUN_PROFILES["stub-trace-agent"];
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildRunCommand never passes opencode --session (adlc-cli 2.17.0 regression)", async () => {
  // opencode's `run --session <id>` continues an EXISTING session; an id it
  // has never seen exits 1 with "Session not found". 2.17.0 passed a minted
  // runId-stepId there and every opencode agent step failed.
  const { buildRunCommand } = await import("../src/run.mjs");
  const { getRunProfile } = await import("../src/registry.mjs");
  const { args } = buildRunCommand("opencode", "do x", { sessionId: "r1-s1" });
  assert.equal(args.indexOf("--session"), -1);
  assert.ok(!args.includes("r1-s1"));
  assert.equal(getRunProfile("opencode").sessionFlag, undefined);
});

test("redactSecrets stays linear on long letter runs", async () => {
  const { redactSecrets } = await import("../src/workflow/redact.mjs");
  const big = "y".repeat(2 * 1024 * 1024);
  const t0 = Date.now();
  redactSecrets(big);
  assert.ok(Date.now() - t0 < 1000, "2MB single-letter redact under 1s");
});


// G2 — Run Logs in the Git Run Ref (#387)
test("G2: truncateLog keeps head and tail lines with a marker", () => {
  const shortText = "line 1\nline 2\nline 3";
  const r1 = truncateLog(shortText, 1000);
  assert.equal(r1.truncated, false);
  assert.equal(r1.text, shortText);

  // Big text over cap
  const lines = [];
  for (let i = 0; i < 1000; i++) {
    lines.push(`line ${i}: some log content that takes space`);
  }
  const bigText = lines.join("\n");
  const maxBytes = 500;
  const r2 = truncateLog(bigText, maxBytes);
  assert.equal(r2.truncated, true);
  assert.ok(r2.text.includes("---"));
  assert.ok(r2.text.includes("bytes total"));
  assert.ok(r2.text.startsWith("line 0:"));
  assert.ok(r2.text.includes("line 999:"));
  assert.ok(Buffer.byteLength(r2.text, "utf-8") <= maxBytes, "result stays within the byte cap");
});

test("G2: truncateLog cuts on UTF-8 boundaries for non-ASCII output", () => {
  // Review finding PR#143 (oferk1): string.slice uses UTF-16 code units,
  // byte offsets — multi-byte output lost its tail and broke the cap.
  const head = "h".repeat(300);
  const mid = "é".repeat(1000); // 2 bytes per char
  const tail = "t".repeat(300);
  const text = head + mid + tail;
  const r = truncateLog(text, 500);
  assert.equal(r.truncated, true);
  assert.equal(r.originalSize, Buffer.byteLength(text, "utf-8"));
  assert.ok(Buffer.byteLength(r.text, "utf-8") <= 500, "byte cap holds for multi-byte text");
  assert.ok(r.text.startsWith(head.slice(0, 100)), "head kept");
  assert.ok(r.text.endsWith("ttt"), "tail kept");
  // Decode must not produce replacement chars (boundary split mid-codepoint)
  assert.ok(!r.text.includes("\uFFFD"), "no replacement characters from split codepoints");

  // Pure multi-byte / emoji log test to strictly enforce cap
  const emojiText = "🔥".repeat(1000); // 4 bytes per emoji
  const rEmoji = truncateLog(emojiText, 500);
  assert.equal(rEmoji.truncated, true);
  assert.ok(Buffer.byteLength(rEmoji.text, "utf-8") <= 500, "byte cap holds for 4-byte emoji text");
  assert.ok(!rEmoji.text.includes("\uFFFD"), "no replacement characters in truncated emoji text");
});

test("G2: captureStepLog redacts secrets and indexes in artifacts.json", () => {
  const { dir } = repo();
  const rd = runDir(dir, "r-g2");
  const secret = "glpat-secret1234567890abcdef";
  const rawLog = `setup completed\ntoken=${secret}\nstep finished`;

  const res = captureStepLog(rd, "step-1", rawLog);
  assert.equal(res.ok, true);

  // Check file exists and is redacted
  const content = readFileSync(res.path, "utf-8");
  assert.ok(!content.includes(secret));
  assert.ok(content.includes("***"));

  // Check artifacts.json
  const arts = readJson(join(rd, "trace", "artifacts.json"));
  assert.equal(arts.artifacts.length, 1);
  const a = arts.artifacts[0];
  assert.equal(a.path, "steps/step-1.log");
  assert.equal(a.storage, "git-ref");
  assert.equal(a.storage_uri, "git-ref://steps/step-1.log");
  assert.equal(a.truncated, false);
  assert.ok(a.content_sha256);
});

test("G2: recordArtifact validates storage scheme", () => {
  const { dir } = repo();
  const rd = runDir(dir, "r-g2-val");

  // Valid storage schemes
  for (const storage of ["git-ref", "s3", "unavailable"]) {
    recordArtifact(rd, {
      path: "test.txt",
      media_type: "text/plain",
      storage_uri: `${storage}://test.txt`,
      storage,
      size: 10,
      content_sha256: "a".repeat(64),
      retention_class: "transcript",
      sensitivity: "redacted",
      producing_event: "step_completed",
    });
  }

  // Invalid storage scheme throws
  assert.throws(() => {
    recordArtifact(rd, {
      path: "test.txt",
      media_type: "text/plain",
      storage_uri: "ftp://test.txt",
      storage: "ftp",
      size: 10,
      content_sha256: "a".repeat(64),
      retention_class: "transcript",
      sensitivity: "redacted",
      producing_event: "step_completed",
    });
  }, /artifact storage must be one of/);
});

test("G1: shell step does not write session.jsonl even after an agent session", async () => {
  const { captureStepTranscript } = await import("../src/workflow/steps/agent.mjs");
  const dir = tempDir("g1-shell-no-session-");
  const runDirPath = runDir(dir, "run-shell-no-sess");
  mkdirSync(runDirPath, { recursive: true });
  const dumpCalls = [];
  const res = await captureStepTranscript({
    projectRoot: dir,
    runId: "run-shell-no-sess",
    stepId: "compile",
    stdout: "hello\n",
    sessionId: null,
    sessionDump: async (id) => {
      dumpCalls.push(id);
      return [{ text: "should-not-appear" }];
    },
  });
  assert.equal(res.ok, true);
  assert.equal(dumpCalls.length, 0, "sessionDump not called when sessionId is null");
  assert.ok(existsSync(join(runDirPath, "steps", "compile.stdout.log")));
  assert.ok(!existsSync(join(runDirPath, "steps", "compile.session.jsonl")), "shell step must not create session.jsonl");
});

test("G1: dumpAgentSession reads the 1.x store schema (opencode-ai@1.18.16) and still the 2.x one", async (t) => {
  const { dumpAgentSession } = await import("../src/workflow/trace.mjs");
  // Probe sqlite3 availability; skip on platforms without it (Windows CI).
  try {
    execFileSync("sqlite3", [":memory:", "SELECT 1"], { encoding: "utf-8" });
  } catch {
    t.skip("sqlite3 not available on this platform");
    return;
  }
  // 1.x store (the factory image pins opencode-ai@1.18.16): session/message/
  // part tables, role inside message.data, assistant text in part.data.
  // 1.18.16 ALSO creates session_message (migration 20260427172553) but never
  // writes it for `opencode run` messages (PR #132 re-review of e395f7de) —
  // so a correct probe must not treat its existence as "this is a 2.x store".
  const db1x = join(tmpdir(), `test-opencode-1x-${Date.now()}.db`);
  const root = "/fake/project";
  const nowMs = Date.now();
  execFileSync("sqlite3", [db1x, `CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_created INTEGER NOT NULL);
CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, data TEXT NOT NULL, time_created INTEGER NOT NULL);
CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, data TEXT NOT NULL, time_created INTEGER NOT NULL);
CREATE TABLE session_message (session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL);
INSERT INTO session VALUES ('sess-1x', '${root.replace(/'/g, "''")}', ${nowMs});
INSERT INTO message VALUES ('m1', 'sess-1x', '{"id":"m1","role":"user"}', ${nowMs});
INSERT INTO message VALUES ('m2', 'sess-1x', '{"id":"m2","role":"assistant"}', ${nowMs});
INSERT INTO part VALUES ('p1', 'm2', 'sess-1x', '{"type":"text","text":"hello from 1.x"}', ${nowMs});
INSERT INTO part VALUES ('p2', 'm1', 'sess-1x', '{"type":"text","text":"user question"}', ${nowMs});`]);
  // 2.x store: session_v2 + session_message with a type column and seq.
  const db2x = join(tmpdir(), `test-opencode-2x-${Date.now()}.db`);
  execFileSync("sqlite3", [db2x, `CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_created INTEGER NOT NULL);
CREATE TABLE session_message (session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL);
INSERT INTO session_v2 VALUES ('sess-2x', '${root.replace(/'/g, "''")}', ${nowMs});
INSERT INTO session_message VALUES ('sess-2x', 'assistant', 1, '{"type":"assistant","content":[{"type":"text","text":"hello from 2.x"}]}');`]);
  try {
    assert.deepEqual(
      await dumpAgentSession("sess-1x", { dbPath: db1x }),
      [{ text: "hello from 1.x" }],
      "1.x store: assistant part text only, user part excluded",
    );
    assert.deepEqual(
      await dumpAgentSession(null, { dbPath: db1x, projectRoot: root }),
      [{ text: "hello from 1.x" }],
      "1.x store: directory fallback resolves the session table",
    );
    assert.deepEqual(
      await dumpAgentSession("sess-2x", { dbPath: db2x }),
      [{ text: "hello from 2.x" }],
      "2.x store unchanged",
    );
  } finally {
    for (const db of [db1x, db2x]) {
      try { rmSync(db); } catch {}
    }
  }
});

test("G1: captureStepTranscript uses captured session id when provided", async () => {
  const { captureStepTranscript } = await import("../src/workflow/steps/agent.mjs");
  const dir = tempDir("g1-captured-sess-");
  const runDirPath = runDir(dir, "run-captured");
  mkdirSync(runDirPath, { recursive: true });
  const dumpCalls = [];
  const res = await captureStepTranscript({
    projectRoot: dir,
    runId: "run-captured",
    stepId: "s1",
    stdout: "out\n",
    sessionId: "captured-ses-abc",
    sessionDump: async (id) => {
      dumpCalls.push(id);
      return [{ text: "captured content" }];
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(dumpCalls, ["captured-ses-abc"]);
  assert.ok(readFileSync(join(runDirPath, "steps", "s1.session.jsonl"), "utf-8").includes("captured content"));
});

test("G1: dumpAgentSession returns [] when sessionId is null and no projectRoot", async () => {
  const { dumpAgentSession } = await import("../src/workflow/trace.mjs");
  const calls = [];
  const rows = await dumpAgentSession(null, {
    query: async (dbPath, sessionId) => {
      calls.push([dbPath, sessionId]);
      return [{ type: "assistant", content: [{ type: "text", text: "fallback" }] }];
    },
  });
  assert.equal(calls.length, 0, "custom query not called without projectRoot");
  assert.equal(rows.length, 0);
});

test("G1: dumpAgentSession falls back to directory-scoped session when sessionId is null", async (t) => {
  const { dumpAgentSession } = await import("../src/workflow/trace.mjs");
  // Probe sqlite3 availability; skip on platforms without it (Windows CI).
  let sqlite3Available = false;
  try {
    execFileSync("sqlite3", [":memory:", "SELECT 1"], { encoding: "utf-8" });
    sqlite3Available = true;
  } catch {
    sqlite3Available = false;
  }
  if (!sqlite3Available) {
    t.skip("sqlite3 not available on this platform");
    return;
  }
  // Create a temp DB with session_v2 so the fallback has something to query.
  const tmpDb = join(tmpdir(), `test-fallback-${Date.now()}.db`);
  const projectRoot = "/fake/project";
  const nowMs = Date.now();
  execFileSync("sqlite3", [tmpDb, `CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_created INTEGER NOT NULL); INSERT INTO session_v2 VALUES ('fallback-sess-42', '${projectRoot.replace(/'/g, "''")}', ${nowMs});`]);
  try {
    const calls = [];
    const rows = await dumpAgentSession(null, {
      projectRoot,
      dbPath: tmpDb,
      query: async (dbPath, sessionId) => {
        calls.push([dbPath, sessionId]);
        return [{ type: "assistant", content: [{ type: "text", text: "fallback" }] }];
      },
    });
    assert.equal(calls.length, 1, "custom query called once");
    assert.equal(calls[0][1], "fallback-sess-42", "resolved to directory-scoped session id");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].text, "fallback");
  } finally {
    try { rmSync(tmpDb); } catch {}
  }
});

test("G1: directory fallback picks the freshest session across session and session_v2 (PR #132 re-review item 3)", async (t) => {
  const { dumpAgentSession } = await import("../src/workflow/trace.mjs");
  try {
    execFileSync("sqlite3", [":memory:", "SELECT 1"], { encoding: "utf-8" });
  } catch {
    t.skip("sqlite3 not available on this platform");
    return;
  }
  // A 2.x store migrated from 1.x can carry BOTH tables: session_v2 holds
  // only stale pre-migration rows while fresh sessions (this run's session
  // included) live in session. Preferring session_v2 blindly resolves the
  // wrong (stale) session id (PR #132 re-review item 3).
  const tmpDb = join(tmpdir(), `test-fallback-stale-${Date.now()}.db`);
  const projectRoot = "/fake/project";
  const nowMs = Date.now();
  const staleMs = nowMs - 3 * 60 * 60 * 1000; // 3h old, inside the 24h window
  execFileSync("sqlite3", [tmpDb, `CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_created INTEGER NOT NULL);
CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_created INTEGER NOT NULL);
INSERT INTO session_v2 VALUES ('stale-sess', '${projectRoot.replace(/'/g, "''")}', ${staleMs});
INSERT INTO session VALUES ('fresh-sess', '${projectRoot.replace(/'/g, "''")}', ${nowMs});`]);
  try {
    const calls = [];
    await dumpAgentSession(null, {
      projectRoot,
      dbPath: tmpDb,
      query: async (dbPath, sessionId) => {
        calls.push(sessionId);
        return [{ type: "assistant", content: [{ type: "text", text: "fresh" }] }];
      },
    });
    assert.deepEqual(calls, ["fresh-sess"], "must resolve the freshest session, not prefer session_v2");
  } finally {
    try { rmSync(tmpDb); } catch {}
  }
});


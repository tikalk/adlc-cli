// Regression and feature tests for upstream spec-kit workflow sync
// (adbd62a..3a826c99) and adlc-cli hardening fixes.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  evaluateExpression,
  evaluateCondition,
} from "../src/workflow/expressions.mjs";
import { StepContext, StepStatus, RunStatus } from "../src/workflow/base.mjs";
import {
  WorkflowEngine,
  WorkflowDefinition,
  RunState,
  validateWorkflow,
} from "../src/workflow/engine.mjs";
import { STEP_REGISTRY } from "../src/workflow/registry.mjs";
import { GateStep } from "../src/workflow/steps/gate.mjs";
import { ShellStep } from "../src/workflow/steps/shell.mjs";
import {
  CommandStep,
  PromptStep,
  createByteBoundedBuffer,
  resolveAgentSetting,
} from "../src/workflow/steps/agent.mjs";
import { installWorkflow, WorkflowRegistry } from "../src/workflow/catalog.mjs";
import { buildRunCommand, runTask } from "../src/run.mjs";

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bin", "adlc-cli.mjs");

function makeTmp(prefix = "adlc-wf-sync-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function runCli(cwd, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf-8",
    timeout: 30_000,
  });
}

// ── Expressions: parser fixes & new filters ──────────────────────────────

test("expressions: parenthesized boolean groups and pipes (#4417)", () => {
  const ctx = { inputs: { a: true, b: false, c: false, payload: '["x","y"]' } };
  assert.equal(evaluateExpression("{{ (inputs.b or inputs.a) and inputs.a }}", ctx), true);
  assert.equal(evaluateExpression("{{ (inputs.a or inputs.b) and inputs.c }}", ctx), false);
  assert.equal(evaluateExpression("{{ (inputs.payload | from_json | length) }}", ctx), 2);
  assert.equal(evaluateExpression("{{ ((inputs.a)) }}", ctx), true);
});

test("expressions: and/or short-circuit protects guarded operands (#4923)", () => {
  const empty = { inputs: { payload: "", ok: true } };
  assert.equal(evaluateExpression("{{ inputs.payload != '' and (inputs.payload | from_json | length) }}", empty), false);
  assert.equal(evaluateExpression("{{ inputs.ok or (inputs.payload | from_json) }}", empty), true);

  const filled = { inputs: { payload: '["a"]', ok: false } };
  assert.equal(evaluateExpression("{{ inputs.payload != '' and (inputs.payload | from_json | length) }}", filled), true);
  assert.equal(evaluateExpression("{{ inputs.ok or (inputs.payload | from_json | length) }}", filled), true);
});

test("expressions: negative and chained list indices (#4416, #5624)", () => {
  const ctx = {
    steps: {
      s1: {
        output: {
          items: ["first", "middle", "last"],
          matrix: [["a", "b"], ["c", "d"]],
        },
      },
    },
  };
  assert.equal(evaluateExpression("{{ steps.s1.output.items[-1] }}", ctx), "last");
  assert.equal(evaluateExpression("{{ steps.s1.output.items[-3] }}", ctx), "first");
  assert.equal(evaluateExpression("{{ steps.s1.output.items[-4] }}", ctx), null);
  assert.equal(evaluateExpression("{{ steps.s1.output.matrix[0][1] }}", ctx), "b");
  assert.equal(evaluateExpression("{{ steps.s1.output.matrix[-1][-2] }}", ctx), "c");
  assert.equal(evaluateExpression("{{ steps.s1.output.matrix[5][0] }}", ctx), null);
});

test("expressions: multiline and tab whitespace around operators (#4801)", () => {
  const ctx = { inputs: { skip: true, scope: "docs", tags: ["a", "b"] } };
  assert.equal(evaluateExpression("{{ inputs.skip or\n  inputs.scope == 'other' }}", ctx), true);
  assert.equal(evaluateExpression("{{ 'a'\tin\n\tinputs.tags }}", ctx), true);
  assert.equal(evaluateExpression("{{ 'z'\tnot\n\tin inputs.tags }}", ctx), true);
  assert.equal(evaluateExpression("{{ 'a\n  b' }}", ctx), "a\n  b");
});

test("expressions: chained comparisons evaluate pairwise (#5203)", () => {
  assert.equal(evaluateExpression("{{ 0 <= inputs.n <= 10 }}", { inputs: { n: 5 } }), true);
  assert.equal(evaluateExpression("{{ 0 <= inputs.n <= 10 }}", { inputs: { n: 0 } }), true);
  assert.equal(evaluateExpression("{{ 0 <= inputs.n <= 10 }}", { inputs: { n: 10 } }), true);
  assert.equal(evaluateExpression("{{ 0 <= inputs.n <= 10 }}", { inputs: { n: 50 } }), false);
  assert.equal(evaluateExpression("{{ 0 <= inputs.n <= 10 }}", { inputs: { n: -1 } }), false);
  // Explicit parens end the chain and compare bool <= int → false (#5629).
  assert.equal(evaluateExpression("{{ (0 <= inputs.n) <= 10 }}", { inputs: { n: 5 } }), false);
  // Pairwise short-circuit: stops before evaluating a failing RHS filter in parens.
  assert.equal(evaluateExpression("{{ 5 < 1 < (inputs.bad | from_json) }}", { inputs: { bad: "nope" } }), false);
});

test("expressions: numeric-string ==/!= coercion without coercing booleans (#5310, #5629)", () => {
  assert.equal(evaluateExpression("{{ '10' == 10 }}", {}), true);
  assert.equal(evaluateExpression("{{ '10' != 10 }}", {}), false);
  assert.equal(evaluateExpression("{{ '1e2' == 100 }}", {}), true);
  assert.equal(evaluateExpression("{{ 1e3 }}", {}), 1000);
  assert.equal(evaluateExpression("{{ 1.5e-2 }}", {}), 0.015);
  assert.equal(evaluateExpression("{{ '1' == true }}", {}), false);
  assert.equal(evaluateExpression("{{ '0' == false }}", {}), false);
  assert.equal(evaluateExpression("{{ '1' >= true }}", {}), false);
  assert.equal(evaluateExpression("{{ 1 == true }}", {}), false);
  assert.equal(evaluateExpression("{{ 1 >= true }}", {}), false);
  assert.equal(evaluateExpression("{{ '10' >= 10 }}", {}), true);
});

test("expressions: >53-bit integer strings and overflowing exponent strings stay exact", () => {
  assert.equal(evaluateExpression('{{ "9007199254740992" == "9007199254740993" }}', {}), false);
  assert.equal(evaluateExpression('{{ "9007199254740993" == "9007199254740992" }}', {}), false);
  assert.equal(evaluateExpression('{{ "9007199254740992" != "9007199254740993" }}', {}), true);
  assert.equal(evaluateExpression('{{ "9007199254740992" < "9007199254740993" }}', {}), true);
  assert.equal(evaluateExpression('{{ "9007199254740992" == "9007199254740992" }}', {}), true);
  assert.equal(evaluateExpression('{{ "9007199254740993" == 9007199254740992 }}', {}), false);
  assert.equal(evaluateExpression('{{ "9007199254740992" in ["9007199254740993"] }}', {}), false);
  assert.equal(evaluateExpression('{{ "1e500" == "1e600" }}', {}), false);
  assert.equal(evaluateExpression('{{ "1e500" != "1e600" }}', {}), true);
  assert.equal(evaluateExpression('{{ "1e500" == "1e500" }}', {}), true);
  assert.equal(evaluateExpression('{{ "-1e500" == "-1e600" }}', {}), false);
  assert.equal(evaluateExpression('{{ "9007199254740993" == "9007199254740992.0" }}', {}), false);
  assert.equal(evaluateExpression('{{ "9007199254740993.0" == "9007199254740992.0" }}', {}), false);
  assert.equal(evaluateExpression('{{ "9007199254740993.0" == "9007199254740992" }}', {}), false);
  assert.equal(evaluateExpression('{{ "9007199254740993.0" == 9007199254740992 }}', {}), false);
  assert.equal(evaluateExpression('{{ "9007199254740992.0" == "9007199254740992" }}', {}), true);
  assert.equal(evaluateExpression('{{ "9007199254740991.0" == 9007199254740991 }}', {}), true);
  assert.equal(evaluateExpression('{{ "9007199254740993." == "9007199254740992." }}', {}), false);
  assert.equal(evaluateExpression('{{ "9007199254740993.5" == "9007199254740992.5" }}', {}), false);
  assert.equal(evaluateExpression('{{ "100000000000000000000" > "9.5" }}', {}), true);
  assert.equal(evaluateExpression('{{ "100000000000000000000" < "9.5" }}', {}), false);
  assert.equal(evaluateExpression('{{ "-100000000000000000000" < "-9.5" }}', {}), true);
  assert.equal(evaluateExpression('{{ "1e500" < "1e1000" }}', {}), true);
  assert.equal(evaluateExpression('{{ "-0.0" == "0" }}', {}), true);
  assert.equal(evaluateExpression('{{ "9007199254740993.0" in ["9007199254740992.0"] }}', {}), false);
  // Trailing-dot and leading-dot scientific strings match lexer NUMBER_RE.
  assert.equal(evaluateExpression('{{ "1.e5" == "100000" }}', {}), true);
  assert.equal(evaluateExpression('{{ ".5e2" == "50" }}', {}), true);
  assert.equal(evaluateExpression('{{ "-1.e5" == "-100000" }}', {}), true);
  assert.equal(evaluateExpression('{{ "+1.e-2" == "0.01" }}', {}), true);
  assert.equal(evaluateExpression('{{ "-.5e2" == "-50" }}', {}), true);
  assert.equal(evaluateExpression('{{ "+.5e+2" == "50" }}', {}), true);
  assert.equal(evaluateExpression('{{ "1.e5" == 100000 }}', {}), true);
  assert.equal(evaluateExpression('{{ ".5e2" == 50 }}', {}), true);
  // Mixed string-vs-number comparisons stay exact for finite JS numbers.
  const mixed = { inputs: { a: "9007199254740992.5", b: 9007199254740992 } };
  assert.equal(evaluateExpression("{{ inputs.a == inputs.b }}", mixed), false);
  assert.equal(evaluateExpression("{{ inputs.b == inputs.a }}", mixed), false);
  assert.equal(evaluateExpression("{{ inputs.a > inputs.b }}", mixed), true);
  assert.equal(evaluateExpression("{{ inputs.b < inputs.a }}", mixed), true);
  assert.equal(evaluateExpression('{{ "1e-999999999" == 0 }}', {}), false);
  assert.equal(evaluateExpression('{{ 0 == "1e-999999999" }}', {}), false);
  assert.equal(evaluateExpression('{{ "1e-999999999" > 0 }}', {}), true);
  assert.equal(evaluateExpression('{{ 0 < "1e-999999999" }}', {}), true);
  assert.equal(evaluateExpression('{{ 0 == "-0.0" }}', {}), true);
  assert.equal(evaluateExpression('{{ "-0.0" == 0 }}', {}), true);
  assert.equal(evaluateExpression('{{ inputs.z == "-0.0" }}', { inputs: { z: -0 } }), true);
  assert.equal(evaluateExpression('{{ "0.0000001" == inputs.n }}', { inputs: { n: 1e-7 } }), true);
  assert.equal(evaluateExpression('{{ "1e500" == 1e500 }}', {}), false);
  assert.equal(evaluateExpression('{{ 1e500 == "1e500" }}', {}), false);
  assert.equal(evaluateExpression('{{ "1e500" == inputs.inf }}', { inputs: { inf: Infinity } }), false);
  assert.equal(evaluateExpression('{{ inputs.ninf == "-1e500" }}', { inputs: { ninf: -Infinity } }), false);
  // Non-finite JS numbers never coerce against numeric strings in ordering either.
  assert.equal(evaluateExpression('{{ "10" < inputs.inf }}', { inputs: { inf: Infinity } }), false);
  assert.equal(evaluateExpression('{{ inputs.inf > "10" }}', { inputs: { inf: Infinity } }), false);
  assert.equal(evaluateExpression('{{ "10" <= inputs.inf }}', { inputs: { inf: Infinity } }), false);
  assert.equal(evaluateExpression('{{ "10" > inputs.ninf }}', { inputs: { ninf: -Infinity } }), false);
  assert.equal(evaluateExpression('{{ inputs.ninf < "10" }}', { inputs: { ninf: -Infinity } }), false);
  assert.equal(evaluateExpression('{{ "10" >= inputs.ninf }}', { inputs: { ninf: -Infinity } }), false);
  assert.equal(evaluateExpression("{{ 10 < inputs.inf }}", { inputs: { inf: Infinity } }), true);
  assert.equal(evaluateExpression('{{ "nan" == NaN }}', {}), false);
  assert.equal(evaluateExpression('{{ NaN == "nan" }}', {}), false);
  assert.equal(evaluateExpression('{{ inputs.s == inputs.n }}', { inputs: { s: "nan", n: NaN } }), false);
  assert.equal(evaluateExpression('{{ inputs.n == inputs.s }}', { inputs: { s: "nan", n: NaN } }), false);
});

test("expressions: multi-arg filter calls rejected while list literal args work (#3893)", () => {
  assert.throws(() => evaluateExpression("{{ inputs.missing | default(1, 2) }}", { inputs: {} }), /unsupported form/);
  assert.throws(() => evaluateExpression("{{ inputs.tags | join(',', 'x') }}", { inputs: { tags: ["a"] } }), /unsupported form/);
  assert.deepEqual(evaluateExpression("{{ inputs.missing | default([1, 2]) }}", { inputs: {} }), [1, 2]);
  assert.throws(() => evaluateExpression("{{ inputs.count + 1 }}", { inputs: { count: 1 } }), /Unexpected character/);
});

test("expressions: upper, lower, split, length, and to_json filters (#4766, #5637)", () => {
  const ctx = {
    inputs: {
      name: "AbC",
      csv: "a,b,c",
      items: [1, 2, 3],
      obj: { b: 2, a: 1, emoji: "😀", uni: "שלום" },
      lone: "\ud800",
      mapObj: { a: 1 },
    },
  };
  assert.equal(evaluateExpression("{{ inputs.name | upper }}", ctx), "ABC");
  assert.equal(evaluateExpression("{{ inputs.name | lower }}", ctx), "abc");
  assert.deepEqual(evaluateExpression("{{ inputs.csv | split(',') }}", ctx), ["a", "b", "c"]);
  assert.equal(evaluateExpression("{{ inputs.items | length }}", ctx), 3);
  assert.equal(evaluateExpression("{{ inputs.name | length }}", ctx), 3);
  assert.equal(evaluateCondition("{{ inputs.items | length }}", ctx), true);
  assert.equal(evaluateCondition("{{ '' | length }}", ctx), false);
  // Deterministic sorted keys, non-ASCII and emoji preserved verbatim.
  assert.equal(evaluateExpression("{{ inputs.obj | to_json }}", ctx), '{"a":1,"b":2,"emoji":"😀","uni":"שלום"}');
  // Own __proto__ keys (e.g. from JSON.parse) are preserved instead of dropped.
  assert.equal(
    evaluateExpression("{{ inputs.raw | from_json | to_json }}", { inputs: { raw: '{"__proto__":{"a":1},"b":2}' } }),
    '{"__proto__":{"a":1},"b":2}',
  );
  // Lone UTF-16 surrogate escaped so output stays valid UTF-8 (#5637).
  assert.equal(evaluateExpression("{{ inputs.lone | to_json }}", ctx), '"\\ud800"');
  // Strict validation on new filters.
  assert.throws(() => evaluateExpression("{{ 42 | upper }}", ctx), /upper: expected a string/);
  assert.throws(() => evaluateExpression("{{ 42 | lower }}", ctx), /lower: expected a string/);
  assert.throws(() => evaluateExpression("{{ 'a,b' | split('') }}", ctx), /separator must not be empty/);
  assert.throws(() => evaluateExpression("{{ 42 | split(',') }}", ctx), /split: expected a string value/);
  assert.throws(() => evaluateExpression("{{ inputs.mapObj | length }}", ctx), /length: expected a list or string/);
  assert.throws(() => evaluateExpression("{{ inputs.name | upper('x') }}", ctx), /upper: expected/);
  assert.throws(() => evaluateExpression("{{ inputs.name | to_json() }}", ctx), /to_json: expected/);
  assert.throws(() => evaluateExpression("{{ inputs.bad | to_json }}", { inputs: { bad: NaN } }), /non-finite/);
});

// ── Gate prompt interrupt & EOF safety (#4529) ───────────────────────────

test("gate prompt: EOF prefers declared reject/abort option, SIGINT interrupts (#4529)", async () => {
  const sendEof = async (options) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const p = GateStep.prompt("Approve?", options, { input, output });
    input.end();
    return p;
  };
  assert.equal(await sendEof(["reject", "approve"]), "reject");
  assert.equal(await sendEof(["approve", "reject", "request-changes"]), "reject");
  assert.equal(await sendEof(["approve", "abort", "continue"]), "abort");
  assert.equal(await sendEof(["approve", "reject"]), "reject");

  const sigInput = new PassThrough();
  const sigOutput = new PassThrough();
  sigOutput.isTTY = true;
  const sigPromise = GateStep.prompt("Approve?", ["approve", "reject"], { input: sigInput, output: sigOutput });
  // With a TTY output, Node readline translates Ctrl-C (\x03) into the rl 'SIGINT' event.
  setImmediate(() => sigInput.write("\x03"));
  await assert.rejects(() => sigPromise, (err) => err.code === "GATE_INTERRUPTED");
});

// ── Engine: input-before-snapshot (#5435), save-before-log (#5492), coerceInput (#5027) ─

test("engine: invalid startup inputs leave existing run snapshot untouched (#5435)", async () => {
  const { dir, cleanup } = makeTmp();
  try {
    const wfPath = join(dir, "wf.yml");
    writeFileSync(wfPath, `schema_version: "1.0"
workflow: { id: snap-test, name: Snap, version: "1.0.0" }
inputs:
  count: { type: number, required: true }
steps:
  - id: s1
    type: shell
    run: "echo ok"
`, "utf-8");
    const runDir = join(dir, ".adlc", "workflows", "runs", "keepme01");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "workflow.yml"), "original-snapshot\n", "utf-8");

    const engine = new WorkflowEngine(dir);
    const def = engine.loadWorkflow(wfPath);
    await assert.rejects(() => engine.execute(def, {}, "keepme01", STEP_REGISTRY), /Required input/);
    assert.equal(readFileSync(join(runDir, "workflow.yml"), "utf-8"), "original-snapshot\n");

    await assert.rejects(() => engine.execute(def, {}, "freshbad", STEP_REGISTRY), /Required input/);
    assert.equal(existsSync(join(dir, ".adlc", "workflows", "runs", "freshbad")), false);
  } finally {
    cleanup();
  }
});

test("engine: state.save() runs before state.appendLog() on finish and failure (#5492)", async () => {
  const { dir, cleanup } = makeTmp();
  const origAppend = RunState.prototype.appendLog;
  try {
    const wfPath = join(dir, "wf.yml");
    writeFileSync(wfPath, `schema_version: "1.0"
workflow: { id: log-fail, name: Log Fail, version: "1.0.0" }
steps:
  - id: s1
    type: shell
    run: "echo ok"
`, "utf-8");
    RunState.prototype.appendLog = async function (entry) {
      if (entry.event === "workflow_finished") throw new Error("disk full on log");
      return origAppend.call(this, entry);
    };
    const engine = new WorkflowEngine(dir);
    const def = engine.loadWorkflow(wfPath);
    await assert.rejects(() => engine.execute(def, {}, "logfail1", STEP_REGISTRY), /disk full on log/);
    const state = JSON.parse(readFileSync(join(dir, ".adlc", "workflows", "runs", "logfail1", "state.json"), "utf-8"));
    assert.equal(state.status, RunStatus.COMPLETED, "state.json must not remain stuck in running");
    assert.equal(
      existsSync(join(dir, ".adlc", "workflows", "runs", "logfail1", "lease.json")),
      false,
      "lease.json must be released even when appendLog throws",
    );

    // Failure path in execute() also persists status and releases lease.
    const failWfPath = join(dir, "wf-throw.yml");
    writeFileSync(failWfPath, `schema_version: "1.0"
workflow: { id: log-fail-err, name: Log Fail Err, version: "1.0.0" }
steps:
  - id: s1
    type: shell
    run: "{{ 'x' | nosuchfilter }}"
`, "utf-8");
    RunState.prototype.appendLog = async function (entry) {
      if (entry.event === "workflow_failed") throw new Error("disk full on fail log");
      return origAppend.call(this, entry);
    };
    const failDef = engine.loadWorkflow(failWfPath);
    await assert.rejects(
      () => engine.execute(failDef, {}, "logfail2", STEP_REGISTRY),
      (err) => {
        assert.match(err.message, /disk full on fail log/);
        assert.deepEqual(err.adlcRun, { runId: "logfail2", status: RunStatus.FAILED });
        return true;
      },
    );
    const failState = JSON.parse(readFileSync(join(dir, ".adlc", "workflows", "runs", "logfail2", "state.json"), "utf-8"));
    assert.equal(failState.status, RunStatus.FAILED);
    assert.equal(
      existsSync(join(dir, ".adlc", "workflows", "runs", "logfail2", "lease.json")),
      false,
      "lease.json must be released when workflow_failed appendLog throws",
    );

    // Resume path also releases lease on appendLog throw (finish and failure).
    const resDir = join(dir, ".adlc", "workflows", "runs", "reslog1");
    mkdirSync(resDir, { recursive: true });
    writeFileSync(join(resDir, "workflow.yml"), readFileSync(wfPath, "utf-8"), "utf-8");
    const paused = new RunState({ runId: "reslog1", workflowId: "log-fail", projectRoot: dir });
    paused.status = RunStatus.PAUSED;
    paused.currentStepIndex = 0;
    await paused.save();
    RunState.prototype.appendLog = async function (entry) {
      if (entry.event === "workflow_finished") throw new Error("disk full on resume log");
      return origAppend.call(this, entry);
    };
    await assert.rejects(() => engine.resume("reslog1", null, STEP_REGISTRY), /disk full on resume log/);
    const resState = JSON.parse(readFileSync(join(resDir, "state.json"), "utf-8"));
    assert.equal(resState.status, RunStatus.COMPLETED);
    assert.equal(existsSync(join(resDir, "lease.json")), false, "lease.json must be released when resume appendLog throws");

    const resFailDir = join(dir, ".adlc", "workflows", "runs", "reslog2");
    mkdirSync(resFailDir, { recursive: true });
    writeFileSync(join(resFailDir, "workflow.yml"), readFileSync(failWfPath, "utf-8"), "utf-8");
    const pausedFail = new RunState({ runId: "reslog2", workflowId: "log-fail-err", projectRoot: dir });
    pausedFail.status = RunStatus.PAUSED;
    pausedFail.currentStepIndex = 0;
    await pausedFail.save();
    RunState.prototype.appendLog = async function (entry) {
      if (entry.event === "resume_failed") throw new Error("disk full on resume_failed log");
      return origAppend.call(this, entry);
    };
    await assert.rejects(
      () => engine.resume("reslog2", null, STEP_REGISTRY),
      (err) => {
        assert.match(err.message, /disk full on resume_failed log/);
        assert.deepEqual(err.adlcRun, { runId: "reslog2", status: RunStatus.FAILED });
        return true;
      },
    );
    const resFailState = JSON.parse(readFileSync(join(resFailDir, "state.json"), "utf-8"));
    assert.equal(resFailState.status, RunStatus.FAILED);
    assert.equal(existsSync(join(resFailDir, "lease.json")), false, "lease.json must be released when resume_failed appendLog throws");
  } finally {
    RunState.prototype.appendLog = origAppend;
    cleanup();
  }
});

test("coerceInput: rejects blank number strings and unsafe integers (> 2^53) (#5027)", () => {
  assert.throws(() => WorkflowEngine.coerceInput("n", "", { type: "number" }), /expected a number/);
  assert.throws(() => WorkflowEngine.coerceInput("n", "   ", { type: "number" }), /expected a number/);
  assert.throws(
    () => WorkflowEngine.coerceInput("id", "9007199254740993", { type: "number" }),
    /exceeds JavaScript safe integer range/,
  );
  assert.throws(
    () => WorkflowEngine.coerceInput("id", "-9007199254740993", { type: "number" }),
    /exceeds JavaScript safe integer range/,
  );
  assert.equal(WorkflowEngine.coerceInput("id", "9007199254740991", { type: "number" }), 9007199254740991);
  assert.equal(WorkflowEngine.coerceInput("r", "3.14", { type: "number" }), 3.14);
});

// ── Shell step: env expr error, NUL check, strict mode (#5181), group kill ─

test("shell: env expression errors and NUL values return FAILED; strict forbids {{ in run (#5181)", async () => {
  const { dir, cleanup } = makeTmp();
  try {
    const shell = new ShellStep();
    const ctx = new StepContext({ projectRoot: dir, runId: "sh01", inputs: { nul: "a\0b", v: "hi" } });

    const badEnv = await shell.execute(
      { id: "s1", run: "echo ok", env: { BAD: "{{ 'x' | nosuchfilter }}" } },
      ctx,
    );
    assert.equal(badEnv.status, StepStatus.FAILED);
    assert.match(badEnv.error, /env "BAD"/);

    const nulEnv = await shell.execute(
      { id: "s2", run: "echo ok", env: { BAD: "{{ inputs.nul }}" } },
      ctx,
    );
    assert.equal(nulEnv.status, StepStatus.FAILED);
    assert.match(nulEnv.error, /NUL/);

    const badStrict = { id: "s3", strict: true, run: "echo {{ inputs.v }}" };
    assert.match(shell.validate(badStrict).join(" "), /strict mode forbids expressions/);
    const execStrict = await shell.execute(badStrict, ctx);
    assert.equal(execStrict.status, StepStatus.FAILED);
    assert.match(execStrict.error, /strict mode forbids expressions/);

    assert.match(shell.validate({ id: "s4", strict: "yes", run: "echo ok" }).join(" "), /'strict' must be a boolean/);

    const goodStrict = await shell.execute(
      {
        id: "s5",
        strict: true,
        env: { VALUE: "{{ inputs.v }}" },
        run: `node -e "process.stdout.write(process.env.VALUE)"`,
      },
      ctx,
    );
    assert.equal(goodStrict.status, StepStatus.COMPLETED, goodStrict.error ?? "");
    assert.equal(goodStrict.output.stdout, "hi");
  } finally {
    cleanup();
  }
});

test("shell: timeout kills child process group on POSIX", { skip: process.platform === "win32" }, async () => {
  const { dir, cleanup } = makeTmp();
  try {
    const pidFile = join(dir, "grandchild.pid");
    const result = await new ShellStep().execute(
      {
        id: "slow",
        timeout: 0.3,
        run: `node -e "const fs=require('fs'),cp=require('child_process');const c=cp.spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});fs.writeFileSync(process.env.PIDFILE,String(c.pid));setTimeout(()=>{},30000);"`,
        env: { PIDFILE: pidFile },
      },
      new StepContext({ projectRoot: dir, runId: "grp01" }),
    );
    assert.equal(result.status, StepStatus.FAILED);
    assert.match(result.error, /timed out/);
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf-8").trim());
      await new Promise((r) => setTimeout(r, 150));
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      if (alive) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
      assert.equal(alive, false, `grandchild PID ${pid} survived shell timeout`);
    }
  } finally {
    cleanup();
  }
});

test("shell: maxBuffer overflow surfaces diagnostic in stderr and error", async () => {
  const { dir, cleanup } = makeTmp();
  try {
    const result = await new ShellStep().execute(
      {
        id: "big",
        run: `node -e "const buf=Buffer.alloc(1024*1024,65);let i=0;const w=()=>{while(i<11){i++;if(!process.stdout.write(buf)){process.stdout.once('drain',w);return;}}};w();"`,
      },
      new StepContext({ projectRoot: dir, runId: "buf01" }),
    );
    assert.equal(result.status, StepStatus.FAILED);
    assert.equal(result.output.exit_code, -1);
    assert.match(result.output.stderr, /maxBuffer/);
    assert.match(result.error, /maxBuffer/);
  } finally {
    cleanup();
  }
});

test("shell: signal termination with empty stderr surfaces signal diagnostic", { skip: process.platform === "win32" }, async () => {
  const { dir, cleanup } = makeTmp();
  try {
    const result = await new ShellStep().execute(
      {
        id: "sig",
        run: "kill -TERM $$",
      },
      new StepContext({ projectRoot: dir, runId: "sig01" }),
    );
    assert.equal(result.status, StepStatus.FAILED);
    assert.equal(result.output.exit_code, -1);
    assert.match(result.output.stderr, /signal SIGTERM/);
    assert.match(result.error, /signal SIGTERM/);
  } finally {
    cleanup();
  }
});

// ── Catalog: symlink guards ──────────────────────────────────────────────

test("catalog: refuses symlinks on installed workflow file, dir, and dangling registry", async () => {
  const { dir, cleanup } = makeTmp();
  try {
    const target = join(dir, "victim.yml");
    writeFileSync(target, "original\n", "utf-8");

    const wfDir = join(dir, ".adlc", "workflows", "my-wf");
    mkdirSync(wfDir, { recursive: true });
    symlinkSync(target, join(wfDir, "workflow.yml"));

    await assert.rejects(
      () => installWorkflow(dir, "factory", { as: "my-wf" }),
      /target is a symlink/,
    );
    assert.equal(readFileSync(target, "utf-8"), "original\n");

    // Dangling symlink at workflow-registry.json must be refused too.
    const danglingDir = makeTmp("adlc-wf-dangling-").dir;
    try {
      const regDir = join(danglingDir, ".adlc", "workflows");
      mkdirSync(regDir, { recursive: true });
      symlinkSync(join(danglingDir, "does-not-exist.json"), join(regDir, "workflow-registry.json"));
      assert.throws(() => new WorkflowRegistry(danglingDir), /target is a symlink/);
    } finally {
      rmSync(danglingDir, { recursive: true, force: true });
    }
  } finally {
    cleanup();
  }
});

// ── Agent step: null args (#5016), byte cap (#4957), dispatch settings (#5248) ─

test("createByteBoundedBuffer: truncates at UTF-8 character boundary and handles 0 / -1", () => {
  const buf = createByteBoundedBuffer(6);
  // "a" (1 byte) + "😀" (4 bytes) = 5 bytes; next "😀" (4 bytes) exceeds 6 → must not split.
  buf.append("a😀😀");
  assert.equal(buf.truncated, true);
  assert.equal(buf.toString(), "a😀");
  assert.equal(buf.toString().includes("\ufffd"), false);

  const zero = createByteBoundedBuffer(0);
  zero.append("abc");
  assert.equal(zero.truncated, true);
  assert.equal(zero.toString(), "");

  const unlim = createByteBoundedBuffer(-1);
  unlim.append("hello ");
  unlim.append("world");
  assert.equal(unlim.truncated, false);
  assert.equal(unlim.toString(), "hello world");

  // Multi-byte UTF-8 split across raw Buffer chunk boundaries.
  const emoji = Buffer.from("😀", "utf-8");
  const splitTrunc = createByteBoundedBuffer(2);
  splitTrunc.append(emoji.subarray(0, 2));
  splitTrunc.append(emoji.subarray(2));
  assert.equal(splitTrunc.truncated, true);
  assert.equal(splitTrunc.toString(), "");
  assert.equal(splitTrunc.toString().includes("\ufffd"), false);

  const splitPrefix = createByteBoundedBuffer(3);
  splitPrefix.append(Buffer.concat([Buffer.from("a", "utf-8"), emoji.subarray(0, 2)]));
  splitPrefix.append(emoji.subarray(2));
  assert.equal(splitPrefix.truncated, true);
  assert.equal(splitPrefix.toString(), "a");

  const splitFits = createByteBoundedBuffer(10);
  splitFits.append(emoji.subarray(0, 2));
  splitFits.append(emoji.subarray(2));
  assert.equal(splitFits.truncated, false);
  assert.equal(splitFits.toString(), "😀");

  const byteByByte = createByteBoundedBuffer(4);
  for (let i = 0; i < emoji.byteLength; i++) byteByByte.append(emoji.subarray(i, i + 1));
  assert.equal(byteByByte.truncated, false);
  assert.equal(byteByByte.toString(), "😀");
});

test("agent steps: CommandStep omits null args (#5016), caps stdout/stderr (#4957), guards null runId", async () => {
  const { dir, cleanup } = makeTmp();
  const fakeBin = join(dir, "bin");
  mkdirSync(fakeBin, { recursive: true });
  const fakeOpencode = join(fakeBin, process.platform === "win32" ? "opencode.cmd" : "opencode");
  const script = join(dir, "fake-opencode.mjs");
  writeFileSync(script, `
const args = process.argv.slice(2);
process.stdout.write("ARGS=" + JSON.stringify(args) + "\\n");
process.stdout.write("X".repeat(200) + "\\n");
process.stderr.write("SECRET=glpat-1234567890abcdefghij " + "E".repeat(200) + "\\n");
`, "utf-8");
  if (process.platform === "win32") {
    writeFileSync(fakeOpencode, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf-8");
  } else {
    writeFileSync(fakeOpencode, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf-8");
    chmodSync(fakeOpencode, 0o755);
  }
  const origPath = process.env.PATH;
  process.env.PATH = `${fakeBin}${process.platform === "win32" ? ";" : ":"}${origPath}`;
  try {
    const cmd = new CommandStep();
    const res = await cmd.execute(
      {
        id: "c1",
        command: "demo",
        integration: "opencode",
        capture_max_bytes: 120,
        input: { args: "{{ inputs.missing }}" },
      },
      new StepContext({ projectRoot: dir, runId: null, inputs: {} }),
    );
    assert.equal(res.status, StepStatus.COMPLETED, res.error ?? "");
    assert.equal(res.output.input, "/demo", "null args must not become '/demo null'");
    assert.equal(res.output.stdout_truncated, true);
    assert.equal(res.output.stderr_truncated, true);
    assert.equal(res.output.stderr.includes("glpat-"), false, "stderr must be redacted");
    assert.ok(Buffer.byteLength(res.output.stdout, "utf-8") <= 120);
    assert.ok(Buffer.byteLength(res.output.stderr, "utf-8") <= 120);
  } finally {
    process.env.PATH = origPath;
    cleanup();
  }
});

test("dispatch settings: validation, flag forwarding, and fail-closed on unsupported profile (#5248)", async () => {
  const { dir, cleanup } = makeTmp();
  try {
    const yaml = `schema_version: "1.0"
workflow:
  id: ds-demo
  name: Dispatch Settings
  version: "1.0.0"
  reasoning_effort: high
  context_size:
    opencode: 128k
steps:
  - id: p1
    type: prompt
    prompt: "hello"
    integration: opencode
    reasoning_effort: medium
`;
    const def = WorkflowDefinition.fromString(yaml);
    assert.deepEqual(validateWorkflow(def, STEP_REGISTRY), []);

    const badDef = WorkflowDefinition.fromString(`schema_version: "1.0"
workflow:
  id: ds-bad
  name: Bad
  version: "1.0.0"
  reasoning_effort: "--inject"
steps:
  - id: p1
    type: prompt
    prompt: "hi"
    context_size: "bad value!"
`);
    const errs = validateWorkflow(badDef, STEP_REGISTRY).join("\n");
    assert.match(errs, /workflow\.reasoning_effort/);
    assert.match(errs, /'context_size' must be an argv-safe token/);

    // Existing built-in profiles declare no flag → fail loudly before spawn.
    assert.throws(
      () => buildRunCommand("opencode", "hello", { reasoningEffort: "high" }),
      /agent has no reasoning_effort flag/,
    );
    assert.throws(
      () => buildRunCommand("opencode", "hello", { contextSize: "128k" }),
      /agent has no context_size flag/,
    );

    const promptRes = await new PromptStep().execute(
      { id: "p1", prompt: "hi", integration: "opencode", reasoning_effort: "high" },
      new StepContext({ projectRoot: dir, runId: "dsrun01" }),
    );
    assert.equal(promptRes.status, StepStatus.FAILED);
    assert.match(promptRes.error, /agent has no reasoning_effort flag/);

    // Explicit null/empty entries in a per-agent map win instead of falling through.
    assert.equal(resolveAgentSetting({ opencode: null }, { default: "high" }, "opencode", null), null);
    assert.equal(resolveAgentSetting({ opencode: "" }, { default: "high" }, "opencode", null), null);
    assert.equal(resolveAgentSetting({ default: null }, { default: "high" }, "opencode", null), null);
    assert.equal(resolveAgentSetting({ gemini: null }, { default: "high" }, "gemini-cli", null), null);
    assert.equal(resolveAgentSetting(null, "high", "opencode", null), "high");

    // When step map omits the active agent, errors attribute workflow.<field>.
    const wfAttrRes = await new PromptStep().execute(
      {
        id: "p2",
        prompt: "hi",
        integration: "opencode",
        reasoning_effort: { "claude-code": "low" },
      },
      new StepContext({
        projectRoot: dir,
        runId: "dsrun02",
        defaultReasoningEffort: { opencode: "--inject" },
      }),
    );
    assert.equal(wfAttrRes.status, StepStatus.FAILED);
    assert.match(wfAttrRes.error, /workflow\.reasoning_effort/);
    assert.doesNotMatch(wfAttrRes.error, /step 'reasoning_effort'/);

    // Synthetic profile declaring the flags passes them verbatim.
    const fakeProfile = {
      binary: process.execPath,
      args: ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--"],
      promptPosition: "arg",
      reasoningEffortFlag: "--effort",
      contextSizeFlag: "--ctx",
    };
    const lines = [];
    const { promise } = runTask({
      profile: fakeProfile,
      prompt: "hi",
      reasoningEffort: "high",
      contextSize: "128k",
      cwd: dir,
      onLine: (l) => lines.push(l),
    });
    const exit = await promise;
    assert.equal(exit.code, 0);
    assert.deepEqual(JSON.parse(lines[0]), ["--effort", "high", "--ctx", "128k", "hi"]);
  } finally {
    cleanup();
  }
});

// ── CLI: workflow definition <run_id> --json (#4912) ─────────────────────

test("CLI: workflow definition exports frozen definition, requires --json, rejects symlinks (#4912)", () => {
  const { dir, cleanup } = makeTmp();
  try {
    const runDir = join(dir, ".adlc", "workflows", "runs", "def01");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, "workflow.yml"),
      `schema_version: "1.0"\nworkflow:\n  id: demo-def\n  name: Demo\n  version: "1.0.0"\nsteps:\n  - id: s1\n    type: shell\n    run: "echo hi"\n`,
      "utf-8",
    );

    const noJson = runCli(dir, ["workflow", "definition", "def01"]);
    assert.equal(noJson.status, 2);

    const ok = runCli(dir, ["workflow", "definition", "def01", "--json"]);
    assert.equal(ok.status, 0, ok.stderr);
    const parsed = JSON.parse(ok.stdout);
    assert.equal(parsed.run_id, "def01");
    assert.equal(parsed.definition.workflow.id, "demo-def");
    assert.deepEqual(parsed.workflow_scopes, []);

    const badId = runCli(dir, ["workflow", "definition", "../escape", "--json"]);
    assert.equal(badId.status, 1);

    const symDir = join(dir, ".adlc", "workflows", "runs", "defsym");
    mkdirSync(symDir, { recursive: true });
    symlinkSync(join(runDir, "workflow.yml"), join(symDir, "workflow.yml"));
    assert.equal(lstatSync(join(symDir, "workflow.yml")).isSymbolicLink(), true);
    const symRes = runCli(dir, ["workflow", "definition", "defsym", "--json"]);
    assert.equal(symRes.status, 1);
    assert.match(symRes.stderr, /symlink/);

    // Non-file workflow.yml entry (directory) must be refused.
    const dirLeaf = join(dir, ".adlc", "workflows", "runs", "defdir");
    mkdirSync(join(dirLeaf, "workflow.yml"), { recursive: true });
    const dirLeafRes = runCli(dir, ["workflow", "definition", "defdir", "--json"]);
    assert.equal(dirLeafRes.status, 1);
    assert.match(dirLeafRes.stderr, /not a regular file/);

    // Symlinked runs/<runId> directory (including dangling) must be refused.
    const symRunLink = join(dir, ".adlc", "workflows", "runs", "runsym");
    symlinkSync(runDir, symRunLink);
    const symRunRes = runCli(dir, ["workflow", "definition", "runsym", "--json"]);
    assert.equal(symRunRes.status, 1);
    assert.match(symRunRes.stderr, /run directory is a symlink/);

    const danglingRunLink = join(dir, ".adlc", "workflows", "runs", "rundangle");
    symlinkSync(join(dir, "missing-run-dir"), danglingRunLink);
    const danglingRunRes = runCli(dir, ["workflow", "definition", "rundangle", "--json"]);
    assert.equal(danglingRunRes.status, 1);
    assert.match(danglingRunRes.stderr, /run directory is a symlink/);

    // Symlinked runs/ parent directory (including dangling) must be refused.
    const symRunsRoot = makeTmp("adlc-wf-runs-sym-").dir;
    try {
      mkdirSync(join(symRunsRoot, ".adlc", "workflows"), { recursive: true });
      symlinkSync(join(dir, ".adlc", "workflows", "runs"), join(symRunsRoot, ".adlc", "workflows", "runs"));
      const symRunsRes = runCli(symRunsRoot, ["workflow", "definition", "def01", "--json"]);
      assert.equal(symRunsRes.status, 1);
      assert.match(symRunsRes.stderr, /runs directory is a symlink/);

      rmSync(join(symRunsRoot, ".adlc", "workflows", "runs"));
      symlinkSync(join(symRunsRoot, "does-not-exist"), join(symRunsRoot, ".adlc", "workflows", "runs"));
      const dangleRunsRes = runCli(symRunsRoot, ["workflow", "definition", "def01", "--json"]);
      assert.equal(dangleRunsRes.status, 1);
      assert.match(dangleRunsRes.stderr, /runs directory is a symlink/);
    } finally {
      rmSync(symRunsRoot, { recursive: true, force: true });
    }
  } finally {
    cleanup();
  }
});

// Workflow commands: run/resume/status/validate + the `state` helper family
// (the LLM-executor librarian API, ADR-395).
// Renamed from `factory` (ADR-390-amendment) — no deprecation alias.

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  WorkflowEngine,
  WorkflowDefinition,
  RunState,
  validateWorkflow,
  headlessGateErrors,
  RunStatus,
  LeaseHeldError,
} from "../workflow/engine.mjs";
import { STEP_REGISTRY } from "../workflow/registry.mjs";
import {
  searchCatalog,
  installWorkflow,
  listWorkflows,
} from "../workflow/catalog.mjs";
import {
  stateStart,
  stateAdvance,
  statePause,
  stateFail,
  stateShow,
} from "../workflow/state.mjs";
import { parkRun, restoreRun, pushRunRefMerged, REF_PUSH_NO_RUN_DIR } from "../workflow/refs.mjs";
import { buildBoardIndex } from "../workflow/board.mjs";
import { printWorkflowHelp } from "../help.mjs";
import { classifyWorkflowError, classifyWorkflowStatus } from "../exit-codes.mjs";
import { StepStatus } from "../workflow/base.mjs";
import {
  out,
  err,
  error,
  success,
  failure,
  note,
  warn,
  panel,
  table,
  keyValue,
  createStepTracker,
  combine,
  style,
  tint,
  sym,
  section,
  statusStyle,
  ACCENT,
} from "../ui/index.mjs";

import { buildRunSummary } from "../workflow/summary.mjs";

const RUNS_DIR = ".adlc/workflows/runs";

export async function cmdWorkflow(args, flags, rawArgv) {
  const sub = args[0] ?? "help";
  const rest = args.slice(1);
  switch (sub) {
    case "run":
      return cmdWorkflowRun(rest, rawArgv);
    case "resume":
      return cmdWorkflowResume(rest, rawArgv);
    case "status":
      return cmdWorkflowStatus(rest);
    case "summary":
      return cmdWorkflowSummary(rest, rawArgv);
    case "definition":
      return cmdWorkflowDefinition(rest, rawArgv);
    case "validate":
      return cmdWorkflowValidate(rest, rawArgv);
    case "state":
      return cmdWorkflowState(rest, rawArgv);
    case "park":
      return cmdWorkflowPark(rest, rawArgv);
    case "restore":
      return cmdWorkflowRestore(rest, rawArgv);
    case "ref":
      return cmdWorkflowRef(rest, rawArgv);
    case "board":
      return cmdWorkflowBoard(rest, rawArgv);
    case "search":
      return cmdWorkflowSearch(rest, rawArgv);
    case "add":
      return cmdWorkflowAdd(rest, rawArgv);
    case "list":
      return cmdWorkflowList(rest, rawArgv);
    case "help":
      printWorkflowHelp();
      return 0;
    default:
      err(combine(style("Unknown", "red"), ' ', style(`workflow command: "${sub}"`, "gray")));
      printWorkflowHelp();
      return 1;
  }
}

// ── shared arg helpers ───────────────────────────────────────────────────

// Parse repeatable --input k=v pairs from raw argv (after the subcommand).
function parseInputs(rawArgv, subcommand) {
  const inputs = {};
  const idx = rawArgv.indexOf(subcommand);
  const tail = idx === -1 ? rawArgv : rawArgv.slice(idx + 1);
  for (let i = 0; i < tail.length; i++) {
    if (tail[i] === "--input" || tail[i] === "-i") {
      const pair = tail[++i];
      if (pair === undefined || !pair.includes("=")) {
        throw new Error("--input expects key=value");
      }
      const eq = pair.indexOf("=");
      inputs[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }
  return inputs;
}

// Extract a single --flag value (or null) from raw argv. Both forms are
// accepted: "--flag value" and "--flag=value". The "=" form used to be
// ignored, which silently fell back to the caller's default.
function extractFlagValue(rawArgv, name) {
  const flag = `--${name}`;
  const idx = rawArgv.indexOf(flag);
  if (idx !== -1) {
    const value = rawArgv[idx + 1];
    if (value === undefined || value.startsWith("-")) return null;
    return value;
  }
  const inline = rawArgv.find((arg) => arg.startsWith(`${flag}=`));
  if (inline === undefined) return null;
  const value = inline.slice(flag.length + 1);
  return value === "" ? null : value;
}

function hasFlag(rawArgv, name) {
  return rawArgv.includes(`--${name}`);
}

function installInterruptHandler(engine) {
  const onInt = () => {
    engine.interrupted = true;
    err("");
    err(combine(tint("[workflow]", "gray"), ' ', tint("interrupt received — pausing after current step…", "yellow")));
  };
  process.once("SIGINT", onInt);
  process.once("SIGTERM", onInt);
  return () => {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onInt);
  };
}

// --format json: JSONL lifecycle events to stdout (ADR-390-amendment).
function eventEmitterFor(rawArgv) {
  if (!hasFlag(rawArgv, "format")) return null;
  const fmt = extractFlagValue(rawArgv, "format");
  if (fmt !== "json") return null;
  return (event) => {
    process.stdout.write(JSON.stringify(event) + "\n");
  };
}

function makeEngine(projectRoot, rawArgv) {
  const engine = new WorkflowEngine(projectRoot);
  const emitter = eventEmitterFor(rawArgv);
  // The tracker backs the final step tree; in --format json mode nothing is
  // printed here — the JSONL stream is the only output (ADR-406).
  const tracker = createStepTracker("");
  engine.stepTracker = tracker;
  if (emitter !== null) {
    engine.onEvent = emitter;
  } else {
    engine.onStepStart = (stepId, label) => {
      tracker.add(stepId, stepId);
      tracker.start(stepId, label);
      out(combine('  ', style(sym.step, ACCENT), ' ', tint(stepId, "bold"), ' ', tint(`(${label})`, "gray")));
    };
    engine.onStepComplete = (stepId, label, status, stepError) => {
      if (status === StepStatus.COMPLETED) tracker.complete(stepId, label);
      else if (status === StepStatus.FAILED) tracker.error(stepId, stepError ?? "");
      else if (status === StepStatus.SKIPPED) tracker.skip(stepId, label);
      else if (status === StepStatus.PAUSED) tracker.start(stepId, label);
      else tracker.start(stepId, label);
    };
  }
  return engine;
}

function printRunSummary(state, tracker = null) {
  const rows = [["Status:", state.status]];
  if (state.currentStepId) rows.push(["Current:", state.currentStepId]);
  if (state.error) rows.push(["Error:", state.error]);

  out("");
  out(panel({ title: `Run ${state.runId}`, lines: [keyValue(rows)] }));

  if (tracker && tracker.steps.length > 0) {
    out("");
    out(tracker.render());
  }
}

// ── run ──────────────────────────────────────────────────────────────────

async function cmdWorkflowRun(rest, rawArgv) {
  const source = rest.find((a) => !a.startsWith("-"));
  if (!source) {
    error("workflow source required (file path, installed ID, or built-in like 'factory')");
    err(tint("Usage: adlc-cli workflow run <source> --input key=value [--format json]", "gray"));
    return 1;
  }

  const projectRoot = process.cwd();
  const engine = makeEngine(projectRoot, rawArgv);

  let definition;
  try {
    definition = await engine.loadWorkflow(source);
  } catch (exc) {
    error(exc.message);
    return 1;
  }

  const validationErrors = engine.validate(definition, STEP_REGISTRY);
  if (hasFlag(rawArgv, "headless")) {
    validationErrors.push(...headlessGateErrors(definition));
  }
  if (validationErrors.length > 0) {
    err(combine(style("Error:", "red"), ' workflow validation failed:'));
    for (const message of validationErrors) {
      err(combine('  ', style(sym.failure, "red"), ' ', tint(message, "gray")));
    }
    return 1;
  }

  let inputs;
  try {
    inputs = parseInputs(rawArgv, "run");
  } catch (exc) {
    error(exc.message);
    return 1;
  }

  const agentFlag = extractFlagValue(rawArgv, "agent") ?? extractFlagValue(rawArgv, "a");
  if (agentFlag) {
    process.env.ADLC_AGENT = agentFlag;
  }
  const modelFlag = extractFlagValue(rawArgv, "model") ?? extractFlagValue(rawArgv, "m");
  if (modelFlag) {
    process.env.ADLC_MODEL = modelFlag;
  }
  const modeFlag = extractFlagValue(rawArgv, "mode");
  if (modeFlag) {
    process.env.ADLC_MODE = modeFlag;
  }

  const removeHandlers = installInterruptHandler(engine);
  try {
    const state = await engine.execute(definition, inputs, null, STEP_REGISTRY);
    if (engine.onEvent === null) printRunSummary(state, engine.stepTracker);
    if (state.status === RunStatus.PAUSED) {
      out("");
      note(`Paused at gate. Resume with: adlc-cli workflow resume ${state.runId} --input <verdict>=<choice>`);
    }
    // Lane contract: PAUSED exits 3 so the Argo expression
    // `asInt(lastRetry.exitCode) != 10 && asInt(lastRetry.exitCode) != 3`
    // excludes it from retries.
    return classifyWorkflowStatus(state.status, { fastFailure: state.fastFailure === true }).exitCode;
  } catch (exc) {
    error(exc.message);
    // The engine saved the run as failed before it threw: exit with the
    // "failed" code (never retried by the lane), not the generic 1.
    return classifyWorkflowError(exc).exitCode;
  } finally {
    removeHandlers();
  }
}

// ── resume ───────────────────────────────────────────────────────────────

async function cmdWorkflowResume(rest, rawArgv) {
  const runId = rest.find((a) => !a.startsWith("-"));
  if (!runId) {
    error("run ID required");
    err(tint("Usage: adlc-cli workflow resume <run_id> --input key=value [--format json]", "gray"));
    return 1;
  }

  const projectRoot = process.cwd();
  const engine = makeEngine(projectRoot, rawArgv);

  let inputs;
  try {
    inputs = parseInputs(rawArgv, "resume");
  } catch (exc) {
    error(exc.message);
    return 1;
  }

  const agentFlag = extractFlagValue(rawArgv, "agent") ?? extractFlagValue(rawArgv, "a");
  if (agentFlag) {
    process.env.ADLC_AGENT = agentFlag;
  }
  const modelFlag = extractFlagValue(rawArgv, "model") ?? extractFlagValue(rawArgv, "m");
  if (modelFlag) {
    process.env.ADLC_MODEL = modelFlag;
  }
  const modeFlag = extractFlagValue(rawArgv, "mode");
  if (modeFlag) {
    process.env.ADLC_MODE = modeFlag;
  }

  const removeHandlers = installInterruptHandler(engine);
  try {
    const state = await engine.resume(runId, inputs, STEP_REGISTRY);
    if (engine.onEvent === null) printRunSummary(state, engine.stepTracker);
    if (state.status === RunStatus.PAUSED) {
      out("");
      note(`Still paused. Resume with: adlc-cli workflow resume ${state.runId} --input <verdict>=<choice>`);
    }
    // Lane contract: PAUSED exits 3 so the Argo expression
    // `asInt(lastRetry.exitCode) != 10 && asInt(lastRetry.exitCode) != 3`
    // excludes it from retries.
    return classifyWorkflowStatus(state.status, { fastFailure: state.fastFailure === true }).exitCode;
  } catch (exc) {
    if (exc instanceof LeaseHeldError) {
      error(exc.message);
      return 1;
    }
    error(exc.message);
    // A resume that threw after the run was saved as failed exits with the
    // "failed" code; one that never started (run not found, wrong status)
    // keeps the generic 1.
    return classifyWorkflowError(exc).exitCode;
  } finally {
    removeHandlers();
  }
}

// ── ref push (#388, G3): the review lane's run-ref push ────────────────────

// Push a run dir (the review agent's or script steps' own log dir) as
// refs/factory-runs/<run_id> with union-merge semantics. Fail-soft by
// contract: a push failure warns and exits 0 — a failed ref push never
// changes the run's outcome. A missing run dir exits REF_PUSH_NO_RUN_DIR:
// that is a miswired template, which must stay visible.
function cmdWorkflowRef(rest, rawArgv) {
  const sub = rest[0];
  if (sub !== "push") {
    err("Usage: adlc-cli workflow ref push <run_id> [--remote <name>] [--dir <path>]");
    return 1;
  }
  const runId = rest[1] ?? firstPositional(rest.slice(1), rawArgv);
  const remote = extractFlagValue(rawArgv, "remote") ?? "origin";
  const dirFlag = extractFlagValue(rawArgv, "dir");
  if (!runId) {
    err("Usage: adlc-cli workflow ref push <run_id> [--remote <name>] [--dir <path>]");
    return 1;
  }
  const projectRoot = process.cwd();
  const runDir = dirFlag
    ? (dirFlag.startsWith("/") ? dirFlag : join(projectRoot, dirFlag))
    : join(projectRoot, ".adlc", "workflows", "runs", runId);
  try {
    pushRunRefMerged(projectRoot, runId, runDir, { remote });
    out(`ref pushed ${runId} → ${remote}:refs/factory-runs/${runId}`);
    return 0;
  } catch (exc) {
    if (exc?.code === "REF_PUSH_NO_RUN_DIR") {
      err(`ref push: ${exc.message}`);
      return REF_PUSH_NO_RUN_DIR;
    }
    // Unexpected internal error: fail-soft like every other ref push.
    err(`[workflow] ref push skipped: ${exc?.message ?? exc}`);
    return 0;
  }
}

// ── park / restore (ADR-391-amendment-3) ─────────────────────────────────

// Save a gate-paused run, with the gate's thread handle, to the remote run
// ref so another pod can restore and resume it.
async function cmdWorkflowPark(rest, rawArgv) {
  const runId = firstPositional(rest, rawArgv);
  const handleFile = extractFlagValue(rawArgv, "handle-file");
  if (!runId || !handleFile) {
    err("Usage: adlc-cli workflow park <run_id> --handle-file <path> [--remote <name>]");
    return 1;
  }
  try {
    const ref = parkRun(process.cwd(), runId, { handleFile, remote: extractFlagValue(rawArgv, "remote") ?? "origin" });
    out(`parked ${runId} → ${ref}`);
    return 0;
  } catch (exc) {
    error(exc.message);
    return 1;
  }
}

// Materialize a parked run from the remote run ref into runs/<run_id>/.
async function cmdWorkflowRestore(rest, rawArgv) {
  const runId = firstPositional(rest, rawArgv);
  if (!runId) {
    err("Usage: adlc-cli workflow restore <run_id> [--remote <name>] [--issue-ref <ref>]");
    return 1;
  }
  try {
    const dir = restoreRun(process.cwd(), runId, {
      remote: extractFlagValue(rawArgv, "remote") ?? "origin",
      issueRef: extractFlagValue(rawArgv, "issue-ref"),
    });
    out(`restored ${runId} → ${dir}`);
    return 0;
  } catch (exc) {
    error(exc.message);
    return 1;
  }
}

async function cmdWorkflowSearch(rest, rawArgv) {
  const query = firstPositional(rest, rawArgv) ?? "";
  const results = searchCatalog(query);
  if (results.length === 0) {
    out(tint("No workflows found matching query.", "gray"));
    return 0;
  }
  const rows = results.map((w) => [
    w.id || "",
    w.version || "0.0.0",
    w.name || "",
    w.description || "",
  ]);
  out("");
  out(
    table({
      title: "Workflow catalog",
      columns: [
        { header: "ID", style: ACCENT },
        { header: "Version" },
        { header: "Name" },
        { header: "Description" },
      ],
      rows,
    }),
  );
  out("");
  return 0;
}

async function cmdWorkflowAdd(rest, rawArgv) {
  const idOrUrl = firstPositional(rest, rawArgv);
  if (!idOrUrl) {
    err("Usage: adlc-cli workflow add <id|url> [--as <name>]");
    return 1;
  }
  const asName = extractFlagValue(rawArgv, "as");
  try {
    const result = await installWorkflow(process.cwd(), idOrUrl, { as: asName });
    success(`Installed workflow '${result.id}' to ${result.path}`);
    return 0;
  } catch (exc) {
    error(exc.message);
    return 1;
  }
}

async function cmdWorkflowList(rest, rawArgv) {
  const { installed, bundled } = listWorkflows(process.cwd());

  out("");
  section("Installed workflows");
  if (installed.length === 0) {
    out(tint("  (none installed in this workspace)", "gray"));
  } else {
    const rows = installed.map((w) => [
      w.id || "",
      w.version || "0.0.0",
      w.name || "",
      w.path || "",
    ]);
    out(
      table({
        columns: [
          { header: "ID", style: ACCENT },
          { header: "Version" },
          { header: "Name" },
          { header: "Path" },
        ],
        rows,
      }),
    );
  }

  out("");
  section("Bundled workflows");
  if (bundled.length === 0) {
    out(tint("  (none)", "gray"));
  } else {
    const rows = bundled.map((w) => [
      w.id || "",
      w.version || "0.0.0",
      w.name || "",
      w.description || "",
    ]);
    out(
      table({
        columns: [
          { header: "ID", style: ACCENT },
          { header: "Version" },
          { header: "Name" },
          { header: "Description" },
        ],
        rows,
      }),
    );
  }
  out("");
  return 0;
}

// The first argument that is neither a flag nor a flag's value.
//
// parseArgs strips a flag's name from the positional list but keeps its
// value, so the run id cannot simply be the first positional: in
// `workflow restore --remote origin <run_id>` that would read the
// remote's name as the run id. Every value the valued flags carry is
// therefore excluded before the first positional is taken.
function firstPositional(rest, rawArgv) {
  const consumed = valuedFlagValues(rawArgv);
  for (const token of rest) {
    if (token.startsWith("-")) continue;
    if (consumed.has(token)) continue;
    return token;
  }
  return null;
}

// Flags whose value is a separate argument.
const VALUED_FLAGS = ["handle-file", "remote", "issue-ref", "as", "workflow", "run-id", "step", "status", "output-file", "output-json", "error", "format"];

// Every value the valued flags carry, in either form ("--flag value" and
// "--flag=value").
function valuedFlagValues(rawArgv) {
  const values = new Set();
  for (const arg of rawArgv) {
    for (const name of VALUED_FLAGS) {
      const flag = `--${name}`;
      if (arg === flag) continue;
      if (arg.startsWith(`${flag}=`)) {
        const value = arg.slice(flag.length + 1);
        if (value !== "") values.add(value);
      }
    }
  }
  for (let i = 0; i < rawArgv.length; i++) {
    for (const name of VALUED_FLAGS) {
      if (rawArgv[i] !== `--${name}`) continue;
      const value = rawArgv[i + 1];
      if (value !== undefined && !value.startsWith("-")) values.add(value);
    }
  }
  return values;
}

// ── board (ADR-476 pane of glass v1) ──────────────────────────────────────

// One view over every factory run: local run dirs + remote
// refs/factory-runs/* (ADR-475/490). The index is derived fresh every call
// and never persisted (ADR-325 stateless aggregation; ADR-490 disposable
// index). Degrades per source: an unreachable remote keeps the board
// local-only (warning, exit 0); unreadable refs are skipped and counted.
async function cmdWorkflowBoard(rest, rawArgv) {
  const remote = extractFlagValue(rawArgv, "remote") ?? "origin";
  let board;
  try {
    board = buildBoardIndex({ projectRoot: process.cwd(), remote });
  } catch (exc) {
    error(exc.message);
    return 1;
  }

  // Machine contract for the future web dashboard (ADR-325 SPA): stdout is
  // the JSON index and nothing else; remote errors ride inside the doc.
  if (hasFlag(rawArgv, "format") && extractFlagValue(rawArgv, "format") === "json") {
    out(
      JSON.stringify(
        { runs: board.runs, remoteError: board.remoteError, skippedRemote: board.skippedRemote },
        null,
        2,
      ),
    );
    return 0;
  }

  if (board.remoteError !== null) {
    warn(
      combine(
        style(sym.warn, "yellow"),
        ` remote "${remote}" unreachable — showing local runs only (`,
        tint(board.remoteError, "gray"),
        ")",
      ),
    );
  }

  if (board.runs.length === 0) {
    out("");
    note(`No factory runs found (local ${RUNS_DIR} + ${remote}:refs/factory-runs/*)`);
    if (board.skippedRemote > 0) {
      note(`Skipped ${board.skippedRemote} unreadable remote ref(s)`);
    }
    out("");
    return 0;
  }

  out("");
  out(
    table({
      title: `Factory board — ${board.runs.length} run${board.runs.length === 1 ? "" : "s"} (${remote})`,
      columns: [
        { header: "Run ID", style: ACCENT },
        { header: "Source" },
        { header: "Status" },
        { header: "Current", optional: true },
        { header: "Outcome", optional: true },
        { header: "Retention", optional: true },
        { header: "Issue", optional: true },
        { header: "Updated", optional: true },
      ],
      rows: board.runs.map((r) => [
        r.run_id,
        r.source,
        statusCell(r.status ?? "unknown"),
        r.current_step_id ?? "",
        r.outcome ?? "",
        r.retention_class ?? "",
        r.issue_ref ?? "",
        r.updated_at ?? "",
      ]),
    }),
  );
  if (board.skippedRemote > 0) {
    out("");
    note(`Skipped ${board.skippedRemote} unreadable remote ref(s) — no parsable state.json`);
  }
  out("");
  return 0;
}

// ── status ───────────────────────────────────────────────────────────────

async function cmdWorkflowStatus(rest) {
  const runId = rest.find((a) => !a.startsWith("-"));
  const projectRoot = process.cwd();
  const engine = new WorkflowEngine(projectRoot);

  if (runId) {
    let state;
    try {
      state = loadStateRaw(runId, projectRoot);
    } catch (exc) {
      error(exc.message);
      return 1;
    }
    const rows = [["Status:", state.status]];
    if (state.current_step_id) rows.push(["Current:", state.current_step_id]);

    out("");
    out(panel({ title: `Run ${state.run_id}`, lines: [keyValue(rows)] }));

    const stepResults = state.step_results ?? {};
    const ids = Object.keys(stepResults);
    if (ids.length > 0) {
      const tracker = createStepTracker(`Steps (${ids.length})`);
      for (const id of ids) {
        tracker.add(id, id);
        const status = stepResults[id].status;
        if (status === StepStatus.COMPLETED) tracker.complete(id);
        else if (status === StepStatus.FAILED) tracker.error(id, stepResults[id].error ?? "");
        else if (status === StepStatus.SKIPPED) tracker.skip(id);
        else if (status === StepStatus.RUNNING) tracker.start(id);
        else tracker.add(id, id);
      }
      out("");
      out(tracker.render());
    }
    return 0;
  }

  const runs = engine.listRuns();
  if (runs.length === 0) {
    out("");
    note(`No workflow runs found (${join(projectRoot, RUNS_DIR)})`);
    return 0;
  }
  out("");
  out(
    table({
      title: `Workflow runs (${runs.length})`,
      columns: [
        { header: "Run ID", style: ACCENT },
        { header: "Status" },
        { header: "Current", optional: true },
        { header: "Updated", optional: true },
      ],
      rows: runs.map((run) => [
        run.run_id,
        statusCell(run.status),
        run.current_step_id ?? "",
        run.updated_at ?? "",
      ]),
    }),
  );
  out("");
  return 0;
}

// A status rendered as a colored glyph plus the raw status name.
function statusCell(status) {
  const { glyph, color } = statusStyle(status);
  return combine(style(glyph, color ?? "gray"), " ", status);
}

// ── summary ──────────────────────────────────────────────────────────────
// One end-of-run message built from the run's files (adlc-workspace#66): the
// outcome, the failing step, every MR/PR link, the conclusion, the gate
// answers and who gave them, one line per step. `--json` prints the object.

function cmdWorkflowSummary(rest, rawArgv = []) {
  const runId = rest.find((a) => !a.startsWith("-"));
  if (!runId || !/^[A-Za-z0-9._-]{1,128}$/.test(runId)) {
    err(tint("Usage: adlc-cli workflow summary <run_id> [--json]", "gray"));
    return 1;
  }
  const summary = buildRunSummary(join(process.cwd(), RUNS_DIR, runId));
  if (summary === null) {
    error(`Run state not found: ${join(RUNS_DIR, runId, "state.json")}`);
    return 1;
  }
  if ((rawArgv ?? []).includes("--json") || rest.includes("--json")) {
    console.log(JSON.stringify(summary));
  } else {
    console.log(summary.text);
  }
  return 0;
}

// ── definition (upstream #4912) ──────────────────────────────────────────
// Export the frozen workflow.yml stored with a run as JSON. Requires --json
// (matches upstream `specify workflow definition`).

function cmdWorkflowDefinition(rest, rawArgv = []) {
  const wantsJson = (rawArgv ?? []).includes("--json") || rest.includes("--json");
  if (!wantsJson) {
    err(tint("adlc-cli workflow definition requires --json for now; text output is not yet implemented.", "gray"));
    return 2;
  }
  const runId = rest.find((a) => !a.startsWith("-"));
  if (!runId) {
    error("run ID required");
    err(tint("Usage: adlc-cli workflow definition <run_id> --json", "gray"));
    return 1;
  }
  try {
    RunState.validateRunId(runId);
  } catch (exc) {
    error(exc.message);
    return 1;
  }
  const runsDir = join(process.cwd(), RUNS_DIR);
  const runDir = join(runsDir, runId);
  const defPath = join(runDir, "workflow.yml");
  const missingMsg = `Run '${runId}' has no persisted workflow definition at ${join(RUNS_DIR, runId, "workflow.yml")}`;
  let stat;
  for (const [target, label] of [
    [runsDir, "runs directory"],
    [runDir, "run directory"],
    [defPath, "workflow definition"],
  ]) {
    try {
      stat = lstatSync(target);
    } catch (exc) {
      if (exc?.code === "ENOENT") {
        error(missingMsg);
        return 1;
      }
      error(exc.message);
      return 1;
    }
    if (stat.isSymbolicLink()) {
      error(`Refusing to read workflow definition for run '${runId}': ${label} is a symlink`);
      return 1;
    }
  }
  if (!stat.isFile()) {
    error(`Refusing to read workflow definition for run '${runId}': target is not a regular file`);
    return 1;
  }
  let definition;
  try {
    definition = WorkflowDefinition.fromYamlFile(defPath);
  } catch {
    try {
      const raw = JSON.parse(readFileSync(defPath, "utf-8").replace(/^# serialized from string source\n/, ""));
      definition = new WorkflowDefinition(raw);
    } catch (exc) {
      error(`Invalid workflow definition for run '${runId}': ${exc.message}`);
      return 1;
    }
  }
  console.log(JSON.stringify({ run_id: runId, definition: definition.data, workflow_scopes: [] }));
  return 0;
}

function loadStateRaw(runId, projectRoot) {
  const path = join(projectRoot, RUNS_DIR, runId, "state.json");
  if (!existsSync(path)) {
    throw new Error(`Run state not found: ${path}`);
  }
  return JSON.parse(readFileSync(path, "utf-8"));
}

// ── validate ─────────────────────────────────────────────────────────────

async function cmdWorkflowValidate(rest, rawArgv) {
  const source = rest.find((a) => !a.startsWith("-"));
  if (!source) {
    error("source required");
    err(tint("Usage: adlc-cli workflow validate <workflow.yml|id> [--headless]", "gray"));
    return 1;
  }

  const projectRoot = process.cwd();
  const engine = new WorkflowEngine(projectRoot);
  let definition;
  try {
    definition = await engine.loadWorkflow(source);
  } catch (exc) {
    error(exc.message);
    return 1;
  }

  const errors = engine.validate(definition, STEP_REGISTRY);
  if (hasFlag(rawArgv, "headless")) {
    // --headless: every gate must declare verdict_input (ADR-391-amendment).
    errors.push(...headlessGateErrors(definition));
  }
  if (errors.length === 0) {
    out("");
    success(`${definition.id} (${definition.name} v${definition.version}) — valid`);
    out(combine('  ', tint(`${definition.steps.length} step(s), ${Object.keys(definition.inputs).length} input(s)`, "gray")));
    return 0;
  }
  err(combine(style("Error:", "red"), ' validation failed for ', source, ':'));
  for (const message of errors) {
    err(combine('  ', style(sym.failure, "red"), ' ', tint(message, "gray")));
  }
  return 1;
}

// ── state (LLM-executor librarian API) ───────────────────────────────────

async function cmdWorkflowState(rest, rawArgv) {
  const sub = rest[0] ?? "help";
  const projectRoot = process.cwd();

  try {
    switch (sub) {
      case "start": {
        const workflowSource = extractFlagValue(rawArgv, "workflow");
        if (!workflowSource) {
          error("--workflow <id|path> required");
          err(tint("Usage: adlc-cli workflow state start --workflow <source> [--run-id <id>] [--input k=v]", "gray"));
          return 1;
        }
        const runId = extractFlagValue(rawArgv, "run-id");
        const inputs = parseInputs(rawArgv, "start");
        const state = await stateStart({ projectRoot, workflowSource, runId, inputs });
        process.stdout.write(`${state.runId}\n`);
        return 0;
      }
      case "advance": {
        const runId = rest[1];
        const stepId = extractFlagValue(rawArgv, "step");
        const status = extractFlagValue(rawArgv, "status") ?? "completed";
        if (!runId || !stepId) {
          error("run id and --step <id> required");
          err(tint("Usage: adlc-cli workflow state advance <run_id> --step <id> --status completed|failed [--output-file <path> | --output-json <json>] [--error <msg>]", "gray"));
          return 1;
        }
        if (!["completed", "failed"].includes(status)) {
          error(`--status must be completed|failed, got '${status}'`);
          return 1;
        }
        let output = null;
        const outputFile = extractFlagValue(rawArgv, "output-file");
        if (outputFile) {
          output = { data: readFileSync(outputFile, "utf-8") };
        } else {
          const outputJson = extractFlagValue(rawArgv, "output-json");
          if (outputJson) output = JSON.parse(outputJson);
        }
        // `errorFlag`, not `error`: a binding named `error` here is
        // block-scoped to the whole `case "advance": { … }` block, so it
        // would shadow the imported `error` writer used by the two
        // validation branches above and put them in the temporal dead zone.
        const errorFlag = extractFlagValue(rawArgv, "error");
        const state = await stateAdvance({ projectRoot, runId, stepId, status, output, error: errorFlag });
        process.stdout.write(
          `${state.status}${state.currentStepId ? ` · next: ${state.currentStepId}` : ""}\n`,
        );
        return 0;
      }
      case "pause": {
        const runId = rest[1];
        const stepId = extractFlagValue(rawArgv, "step");
        if (!runId || !stepId) {
          error("run id and --step <id> required");
          err(tint("Usage: adlc-cli workflow state pause <run_id> --step <id>", "gray"));
          return 1;
        }
        const state = await statePause({ projectRoot, runId, stepId });
        process.stdout.write(`paused at ${state.currentStepId}\n`);
        return 0;
      }
      case "fail": {
        const runId = rest[1];
        if (!runId) {
          error("run ID required");
          err(tint("Usage: adlc-cli workflow state fail <run_id> --error <msg>", "gray"));
          return 1;
        }
        const state = await stateFail({ projectRoot, runId, error: extractFlagValue(rawArgv, "error") });
        process.stdout.write(`failed: ${state.error}\n`);
        return 0;
      }
      case "show": {
        const runId = rest[1];
        if (!runId) {
          error("run ID required");
          err(tint("Usage: adlc-cli workflow state show <run_id>", "gray"));
          return 1;
        }
        const state = stateShow({ projectRoot, runId });
        process.stdout.write(
          JSON.stringify({
          run_id: state.runId,
          workflow_id: state.workflowId,
          status: state.status,
          current_step_index: state.currentStepIndex,
          current_step_id: state.currentStepId,
          step_results: Object.fromEntries(
            Object.entries(state.stepResults).map(([k, v]) => [k, { status: v.status, error: v.error ?? null }]),
          ),
          error: state.error,
          }, null, 2) + "\n",
        );
        return 0;
      }
      case "help":
      default:
        // Plain text, deliberately: the `workflow state` family is the
        // LLM-executor's machine API (ADR-395) and its stdout is parsed, not
        // read. ADR-444 rule 2 keeps this family unstyled — the help
        // included, so an agent that runs `state help` gets clean text.
        out("");
        out("Usage: adlc-cli workflow state <command>");
        out("");
        out("Commands:");
        const rows = [
          ["start   --workflow <id|path> [--run-id <id>] [--input k=v]", "Create a run (lease acquired)"],
          ["advance <run_id> --step <id> --status completed|failed", "Record a step result"],
          ["  [--output-file <path> | --output-json <json>] [--error <msg>]", ""],
          ["pause   <run_id> --step <id>", "Park at a gate/checkpoint (lease released)"],
          ["fail    <run_id> --error <msg>", "Terminal failure (lease released)"],
          ["show    <run_id>", "Read-only state access"],
        ];
        const labelWidth = rows.reduce((max, [label]) => Math.max(max, label.length), 0);
        for (const [label, description] of rows) {
          out(description ? `${label.padEnd(labelWidth)}  ${description}` : label);
        }
        return sub === "help" ? 0 : 1;
    }
  } catch (exc) {
    if (exc instanceof LeaseHeldError) {
      error(exc.message);
      return 1;
    }
    error(exc.message);
    return 1;
  }
}

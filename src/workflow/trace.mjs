// Trace bundle v1 (ADR-490) — run identity, lifecycle events and artifact
// metadata written into the run dir, and therefore into the pushed run ref.
//
// Layout:
//   trace/manifest.json   always retained
//   trace/events.jsonl    ADR-362 envelope, ADR-364 canonical types
//   trace/artifacts.json  content-addressed artifact index
//
// Capture-time redaction (ADR-478 amended by ADR-488/490): every string that
// enters the trace passes through the shared text redactor first. Writes are
// fail-soft at the call sites — telemetry never fails a run.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { RunStatus } from "./base.mjs";
import { redactSecrets } from "./redact.mjs";
import { readAgent } from "../utils/init-options.mjs";
import { extractAssistantTexts } from "../format/audit.mjs";
import { currentHeadSha } from "./gate-context.mjs";

export const TRACE_SCHEMA_VERSION = 1;
export const TRANSCRIPT_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const TRANSCRIPT_MAX_REF_BYTES = 20 * 1024 * 1024;

const TRACE_DIR = "trace";
const STEPS_DIR = "steps";
const DEFAULT_AGENT_ID = "adlc-cli";

// ADR-364 canonical event types, keyed by the run-log event name.
const CANONICAL_EVENT_TYPES = Object.freeze({
  workflow_failed: "error",
  resume_failed: "error",
  run_failed: "error",
  workflow_finished: "complete",
  run_completed: "complete",
  gate_paused: "permission_request",
  permission_request: "permission_request",
});

export function tracePaths(runDir) {
  const dir = join(runDir, TRACE_DIR);
  return {
    dir,
    manifest: join(dir, "manifest.json"),
    events: join(dir, "events.jsonl"),
    artifacts: join(dir, "artifacts.json"),
  };
}

// 299 step 1: burst visibility. A tiny interval sampler appends one JSON
// row per tick — container memory + agent-child RSS — next to the step's
// transcript files, so the next OOM can be matched to what the agent did.
// Fail-soft: every error yields {ok:true}; a dead sampler stops rows, never
// the step. The default reader is best-effort (cgroup v2 + /proc pid RSS
// with own-RSS fallback); tests inject `read`.
export function memPaths(runDir, stepId) {
  const safe = String(stepId ?? "step").replace(/[^A-Za-z0-9._-]+/g, "_");
  return {
    memJsonl: join(runDir, STEPS_DIR, `${safe}.mem.jsonl`),
    eventsJsonl: join(runDir, STEPS_DIR, `${safe}.events.jsonl`),
  };
}

// 299 step 1: live event tee. Called per stdout line while the agent runs so
// a killed pod still leaves a timestamped mapping of agent-output-by-time.
// Fail-soft: every error is swallowed; close() is idempotent. Per-file cap:
// lines past TRANSCRIPT_MAX_FILE_BYTES are dropped, never the step.
export function startEventTee(runDir, stepId) {
  let closed = false;
  try {
    mkdirSync(join(runDir, STEPS_DIR), { recursive: true });
  } catch {}
  const path = memPaths(runDir, stepId).eventsJsonl;
  const tee = (line) => {
    if (closed) return;
    const row = JSON.stringify({ t: new Date().toISOString(), line: String(line ?? "") });
    // H1: the pod log survives an OOM kill — mirror first, so a capped file
    // still leaves the burst window in the log (the log is outside the ref).
    try { process.stderr.write(`[adlc agent-event] ${row}\n`); } catch {}
    try {
      try {
        if (statSync(path).size >= TRANSCRIPT_MAX_FILE_BYTES) return;
      } catch {}
      appendFileSync(path, row + "\n", "utf-8");
    } catch {}
  };
  tee.close = async () => { closed = true; };
  return tee;
}

// H2: the number that matters is the AGENT child's RSS, not adlc-cli's.
// /proc read by pid (Linux-only; null elsewhere or for a dead pid, and the
// sampler falls back to our own RSS so the row keeps a number). Tests inject
// `read` for determinism; production passes the spawned pid via `agentPid`.
export function readAgentRssMb(pid) {
  try {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const status = readFileSync(`/proc/${pid}/status`, "utf-8");
    const m = status.match(/^VmRSS:\s+(\d+)\s*kB$/m);
    return m ? Math.round(Number(m[1]) / 1024) : null;
  } catch {
    return null;
  }
}

export function startMemSampler(runDir, stepId, { intervalMs = 5000, read, agentPid } = {}) {
  const readRow = read ?? (() => defaultMemRead(agentPid));
  let timer = null;
  try {
    mkdirSync(join(runDir, STEPS_DIR), { recursive: true });
    const path = memPaths(runDir, stepId).memJsonl;
    timer = setInterval(() => {
      try {
        const s = readRow();
        if (!s) return;
        const row = JSON.stringify({ t: new Date().toISOString(), containerMb: s.containerMb ?? null, agentRssMb: s.agentRssMb ?? null });
        // H1: same mirror as the event tee, before the ref-cap check — the
        // log keeps rows even when the ref budget is spent.
        try { process.stderr.write(`[adlc mem-sample] ${row}\n`); } catch {}
        if (transcriptBytesUsed(runDir) >= TRANSCRIPT_MAX_REF_BYTES) return;
        appendFileSync(path, row + "\n", "utf-8");
      } catch {}
    }, intervalMs);
    if (timer.unref) timer.unref();
  } catch {}
  return async () => { try { if (timer) clearInterval(timer); } catch {} };
}

function defaultMemRead(agentPid) {
  let containerMb = null;
  try {
    containerMb = Math.round(Number(readFileSync("/sys/fs/cgroup/memory.current", "utf-8")) / 1048576);
  } catch {}
  // The agent child is the burst suspect; our own RSS is only the fallback
  // (non-Linux, or the child already reaped — never a null row).
  let agentRssMb = null;
  try {
    agentRssMb = readAgentRssMb(agentPid) ?? Math.round(process.memoryUsage().rss / 1048576);
  } catch {}
  return { containerMb, agentRssMb };
}

// Per-step transcript files (ADR-548): stdout captured on the step seam plus
// the post-step agent-session dump, both inside the run dir so they ship in
// refs/factory-runs/<run_id> via the existing ref write path.
export function transcriptPaths(runDir, stepId) {
  const safe = String(stepId ?? "step").replace(/[^A-Za-z0-9._-]+/g, "_");
  return {
    dir: join(runDir, STEPS_DIR),
    stdoutLog: join(runDir, STEPS_DIR, `${safe}.stdout.log`),
    sessionJsonl: join(runDir, STEPS_DIR, `${safe}.session.jsonl`),
    safeStepId: safe,
  };
}

function nowIso() {
  return new Date().toISOString();
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf-8");
}

// Walk a structured value and redact every string, so the emitted JSON stays
// valid (redacting a serialized document could corrupt it).
function redactDeep(value, env = process.env) {
  if (typeof value === "string") return redactSecrets(value, env);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, env));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, env);
    return out;
  }
  return value;
}

function readFileHash(projectRoot, candidates) {
  for (const rel of candidates) {
    const abs = join(projectRoot, rel);
    if (!existsSync(abs)) continue;
    try {
      return sha256Hex(readFileSync(abs));
    } catch {
      return null;
    }
  }
  return null;
}

function gitValue(projectRoot, args) {
  const out = spawnSync("git", args, {
    cwd: projectRoot,
    encoding: "utf-8",
    maxBuffer: 1024 * 1024,
  });
  if (out.error || out.status !== 0) return null;
  const text = String(out.stdout ?? "").trim();
  return text || null;
}

function issueRefFor(state, issueRef) {
  if (issueRef !== undefined && issueRef !== null && String(issueRef) !== "") return String(issueRef);
  const input = state?.inputs?.issue_ref;
  if (input !== undefined && input !== null && String(input) !== "") return String(input);
  const env = (process.env.ADLC_ISSUE_REF ?? "").trim();
  return env || null;
}

function manifestFor({ state, projectRoot, definition, issueRef, workloadClass }) {
  const agent = readAgent(projectRoot) ?? process.env.ADLC_AGENT ?? null;
  return {
    schema_version: TRACE_SCHEMA_VERSION,
    run_id: state.runId,
    workflow_id: state.workflowId,
    issue_ref: issueRefFor(state, issueRef),
    repository: {
      remote: gitValue(projectRoot, ["config", "--get", "remote.origin.url"]),
      branch: gitValue(projectRoot, ["rev-parse", "--abbrev-ref", "HEAD"]),
      run_start_sha: state.runStartSha ?? currentHeadSha(projectRoot),
      head_sha: currentHeadSha(projectRoot),
    },
    agent: {
      id: agent,
      session_id: process.env.ADLC_AGENT_SESSION_ID ?? null,
      parent_session_id: process.env.ADLC_PARENT_SESSION_ID ?? null,
    },
    model: {
      name: definition?.defaultModel ?? null,
      route: definition?.defaultIntegration ?? null,
    },
    container: {
      image_digest: process.env.ADLC_CONTAINER_IMAGE_DIGEST ?? null,
    },
    config: {
      skill_lock_hash: readFileHash(projectRoot, ["skills-lock.json"]),
      mcp_config_hash: readFileHash(projectRoot, [".mcp.json", ".opencode/mcp.json"]),
    },
    created_at: state.createdAt ?? nowIso(),
    updated_at: nowIso(),
    finished_at: null,
    outcome: state.status ?? RunStatus.RUNNING,
    gateway_cost: null,
    retention_class: "pending",
    workload_class: workloadClass ?? process.env.ADLC_WORKLOAD_CLASS ?? "unknown",
  };
}

// Create the bundle for a run (idempotent). An existing manifest is updated,
// never recreated, so a resumed run keeps its original identity.
export function initTrace(runDir, {
  state = null,
  projectRoot = state?.projectRoot ?? process.cwd(),
  definition = null,
  issueRef = undefined,
  workloadClass = null,
} = {}) {
  const paths = tracePaths(runDir);
  mkdirSync(paths.dir, { recursive: true });

  let manifest;
  if (existsSync(paths.manifest)) {
    try {
      manifest = JSON.parse(readFileSync(paths.manifest, "utf-8"));
      manifest.updated_at = nowIso();
      if (state?.status) manifest.outcome = state.status;
    } catch {
      manifest = manifestFor({ state, projectRoot, definition, issueRef, workloadClass });
    }
  } else {
    manifest = manifestFor({ state, projectRoot, definition, issueRef, workloadClass });
  }
  writeJson(paths.manifest, redactDeep(manifest));

  if (!existsSync(paths.events)) writeFileSync(paths.events, "", "utf-8");
  if (!existsSync(paths.artifacts)) {
    writeJson(paths.artifacts, { schema_version: TRACE_SCHEMA_VERSION, artifacts: [] });
  }
  return manifest;
}

function lastEventName(paths) {
  if (!existsSync(paths.events)) return null;
  try {
    const text = readFileSync(paths.events, "utf-8").trimEnd();
    if (!text) return null;
    const lastLine = text.slice(text.lastIndexOf("\n") + 1);
    return JSON.parse(lastLine)?.payload?.adlc?.event ?? null;
  } catch {
    return null;
  }
}

// Append one ADR-362 envelope. The original run-log entry rides under
// payload.adlc so ADR-362 consumers keep parsing the stream unchanged.
export function appendTraceEvent(runDir, entry = {}, { agentId = DEFAULT_AGENT_ID } = {}) {
  const paths = tracePaths(runDir);
  mkdirSync(paths.dir, { recursive: true });
  if (!existsSync(paths.events)) writeFileSync(paths.events, "", "utf-8");

  const eventName = String(entry.event ?? "log");
  const type = CANONICAL_EVENT_TYPES[eventName] ?? "log";
  const envelope = {
    schema_version: 1,
    agent_id: agentId,
    ts: entry.timestamp ?? nowIso(),
    type,
    payload: { adlc: redactDeep({ ...entry }) },
  };
  appendFileSync(paths.events, JSON.stringify(envelope) + "\n", "utf-8");
  return envelope;
}

function successSampleRate(raw = process.env.ADLC_TRACE_SUCCESS_SAMPLE_RATE) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return 0;
  const rate = Number(raw);
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  return rate >= 1 ? 1 : rate;
}

// Deterministic per-run sampling: the same run always gets the same verdict,
// so re-applying the policy never flips a retained trace into a pruned one.
function sampledIn(runId, rate) {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  const digest = createHash("sha256").update(String(runId)).digest();
  return digest.readUInt32BE(0) / 0x100000000 < rate;
}

// Close the trace at a session boundary. Terminal statuses apply retention:
// failures and aborts keep full events; successes keep only the manifest
// unless the deployment's sampling policy selects the run (fail closed).
export function finalizeTrace(runDir, state, { sampleRate } = {}) {
  const paths = tracePaths(runDir);
  if (!existsSync(paths.manifest)) return null;

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(paths.manifest, "utf-8"));
  } catch {
    return null;
  }

  const status = state?.status ?? manifest.outcome;
  manifest.outcome = status;
  manifest.updated_at = nowIso();

  // ADR-490 replay identity: head_sha must reflect the revision the run
  // actually ended on, not only the one it started from. Steps can move the
  // repo HEAD after initTrace captured it, so refresh at every finalize —
  // run_start_sha keeps the run-start revision for the pair.
  const headSha = currentHeadSha(state?.projectRoot ?? process.cwd());
  if (headSha && manifest.repository) manifest.repository.head_sha = headSha;

  if (status === RunStatus.PAUSED) {
    if (lastEventName(paths) !== "run_paused") {
      appendTraceEvent(runDir, { event: "run_paused", step_id: state?.currentStepId ?? null });
    }
  } else if ([RunStatus.COMPLETED, RunStatus.FAILED, RunStatus.ABORTED].includes(status)) {
    if (status === RunStatus.COMPLETED) {
      if (lastEventName(paths) !== "run_completed") {
        appendTraceEvent(runDir, { event: "run_completed", status });
      }
    } else if (lastEventName(paths) !== "run_failed") {
      appendTraceEvent(runDir, { event: "run_failed", status, error: state?.error ?? null });
    }

    manifest.finished_at = nowIso();
    if (status === RunStatus.COMPLETED) {
      const rate = sampleRate ?? successSampleRate();
      if (sampledIn(manifest.run_id, rate)) {
        // Trimmed is terminal (ADR-548): sampling must not erase the cap signal.
        if (manifest.retention_class !== "trimmed") {
          manifest.retention_class = "full-sampled";
        }
        manifest.trace_pruned = false;
      } else {
        // ADR-548 trimmed supersedes later sampling: keep already-captured
        // transcript legs, only prune the event stream.
        manifest.trace_pruned = true;
        rmSync(paths.events, { force: true });
        if (manifest.retention_class !== "trimmed") {
          manifest.retention_class = "manifest-only";
        }
      }
    } else {
      manifest.retention_class = "full";
      manifest.trace_pruned = false;
    }
  }

  writeJson(paths.manifest, redactDeep(manifest));
  return manifest;
}

const ARTIFACT_FIELDS = ["media_type", "storage_uri", "retention_class", "sensitivity", "producing_event", "storage"];
const SHA256_RE = /^[0-9a-f]{64}$/;
const STORAGE_SCHEMES = ["git-ref", "s3", "unavailable"];

/** Default max bytes for a step log file (5 MiB). Override with ADLC_STEP_LOG_MAX_BYTES. */
export function stepLogMaxBytes() {
  const raw = process.env.ADLC_STEP_LOG_MAX_BYTES;
  if (raw === undefined || raw === "") return 5 * 1024 * 1024;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 5 * 1024 * 1024;
}

/**
 * Truncate text to maxBytes using head+tail strategy.
 * Keeps the first ~half and last ~half, inserting a marker line.
 * Returns { text, truncated, originalSize }.
 */
export function truncateLog(text, maxBytes) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const bytes = encoder.encode(text);
  const originalSize = bytes.length;
  if (originalSize <= maxBytes) {
    return { text, truncated: false, originalSize };
  }

  const markerReserve = 200;
  const available = Math.max(0, maxBytes - markerReserve);
  const headBytes = Math.floor(available / 2);
  const tailBytes = available - headBytes;

  // Byte-based head/tail with UTF-8 boundary alignment: cut the byte
  // array, not the string — string indexes are UTF-16 code units and
  // diverge from byte offsets for any non-ASCII output.
  let headEnd = 0;
  let headByteCount = 0;
  while (headEnd < bytes.length && headByteCount < headBytes) {
    headByteCount++;
    headEnd++;
  }
  while (headEnd > 0 && (bytes[headEnd] & 0xC0) === 0x80) headEnd--; // back to character boundary

  let tailStart = bytes.length;
  let tailByteCount = 0;
  while (tailStart > headEnd && tailByteCount < tailBytes) {
    tailStart--;
    tailByteCount++;
  }
  while (tailStart < bytes.length && (bytes[tailStart] & 0xC0) === 0x80) tailStart++; // fwd to character boundary

  const headText = decoder.decode(bytes.subarray(0, headEnd));
  const tailText = decoder.decode(bytes.subarray(tailStart));
  const marker = "\n--- " + originalSize + " bytes total, " + originalSize + " bytes omitted (middle) ---\n";

  return {
    text: headText + marker + tailText,
    truncated: true,
    originalSize,
  };
}

/**
 * Capture a step log: redact, truncate, write to steps/<step>.log,
 * and index in artifacts.json. Fail-soft: never throws.
 */
export function captureStepLog(runDir, stepId, rawText, env = process.env) {
  try {
    const safeStepId = stepId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const stepsDir = join(runDir, "steps");
    try { mkdirSync(stepsDir, { recursive: true }); } catch {}

    const logPath = join(stepsDir, safeStepId + ".log");
    const redacted = redactSecrets(rawText, env);
    const maxBytes = stepLogMaxBytes();
    const { text, truncated, originalSize } = truncateLog(redacted, maxBytes);

    writeFileSync(logPath, text, "utf-8");
    const sha = sha256Hex(text);
    const size = new TextEncoder().encode(text).length;

    recordArtifact(runDir, {
      path: "steps/" + safeStepId + ".log",
      media_type: "text/plain",
      storage_uri: "git-ref://steps/" + safeStepId + ".log",
      storage: "git-ref",
      size,
      original_size: originalSize,
      truncated,
      content_sha256: sha,
      retention_class: "transcript",
      sensitivity: "redacted",
      producing_event: "step_completed",
    });

    return { ok: true, path: logPath, truncated, originalSize };
  } catch (err) {
    // Fail-soft: index as unavailable
    try {
      const safeStepId = stepId.replace(/[^a-zA-Z0-9_-]/g, "_");
      recordArtifact(runDir, {
        path: "steps/" + safeStepId + ".log",
        media_type: "text/plain",
        storage_uri: "unavailable://steps/" + safeStepId + ".log",
        storage: "unavailable",
        size: 0,
        retention_class: "transcript",
        sensitivity: "redacted",
        producing_event: "step_completed",
      });
    } catch {}
    return { ok: false, error: String(err.message ?? err) };
  }
}

// Append a content-addressed artifact entry. `path` (relative to the run dir)
// hashes a local file; otherwise an explicit content_sha256 is required.
// Invalid input throws — callers decide whether that is fatal.
// Fail-hard cap (ADR-548): stop transcript writes past the per-file / per-ref
// budgets, mark `trimmed`, keep the run going. Per-file: any single write
// larger than TRANSCRIPT_MAX_FILE_BYTES is refused. Per-ref: the running
// total of steps/*.log + steps/*.session.jsonl + steps/*.mem.jsonl +
// steps/*.events.jsonl past TRANSCRIPT_MAX_REF_BYTES
// stops further transcript capture. Callers stay fail-soft: always {ok:true}.
function transcriptBytesUsed(runDir) {
  let total = 0;
  try {
    const dir = join(runDir, STEPS_DIR);
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".stdout.log") && !name.endsWith(".session.jsonl") && !name.endsWith(".mem.jsonl") && !name.endsWith(".events.jsonl")) continue;
      try {
        total += statSync(join(dir, name)).size;
      } catch {}
    }
  } catch {}
  return total;
}

function markTrimmed(runDir) {
  try {
    const paths = tracePaths(runDir);
    const raw = readFileSync(paths.manifest, "utf-8");
    const doc = JSON.parse(raw);
    if (doc.retention_class === "trimmed") return;
    doc.retention_class = "trimmed";
    doc.trace_pruned = false;
    writeJson(paths.manifest, doc);
    try {
      const arts = JSON.parse(readFileSync(paths.artifacts, "utf-8"));
      arts.retention_class = "trimmed";
      writeJson(paths.artifacts, arts);
    } catch {}
  } catch {}
}

// Opencode session dump scoped by session ID (plan step seam):
// rows come from the session store; only assistant texts are kept, via the
// existing audit.mjs extractor. Fail-soft — any store error yields [].
// When sessionId is null/empty or yields no rows, falls back to the latest
// session in the same project directory (time-window query, ADR-session-
// identity-resolution-for-opencode-transcript-dumps).
export async function dumpAgentSession(sessionId, { projectRoot, query = defaultSessionQuery, dbPath } = {}) {
  let rows;
  if (sessionId) {
    try {
      rows = await query(dbPath, sessionId);
    } catch {
      rows = null;
    }
  }
  // Fallback: if no rows and we know the project directory, query by directory
  // + recent time window instead of trusting a global "latest".
  if ((!rows || rows.length === 0) && projectRoot) {
    try {
      const fallbackId = resolveSessionByDirectory(dbPath, projectRoot);
      if (fallbackId) rows = await query(dbPath, fallbackId);
    } catch {
      rows = null;
    }
  }
  const out = [];
  for (const row of rows ?? []) {
    for (const text of extractAssistantTexts(row)) out.push({ text });
  }
  return out;
}

// Query session_v2 by project directory, returning the most recent session id
// in that directory within the last 5 minutes. Returns null when unreachable.
function resolveSessionByDirectory(dbPath, projectRoot) {
  const resolved =
    dbPath ??
    join(homedir() ?? "~", ".local", "share", "opencode", "opencode.db");
  // Schema detection: opencode 2.x keeps sessions in session_v2; 1.x — the
  // factory image pins opencode-ai@1.18.16 — keeps them in session. Both
  // carry the same directory/time_created columns (PR #132 review). A store
  // migrated from 1.x can carry both tables with session_v2 stale — pick the
  // freshest row across whichever of the two exist (PR #132 re-review item 3).
  const tables = opencodeTables(resolved);
  const candidates = [tables.has("session_v2") && "session_v2", tables.has("session") && "session"].filter(Boolean);
  if (candidates.length === 0) return null;
  // Look back 24 hours so long-running plan/implement steps (often > 5 min)
  // are still found. The directory scope already isolates this project;
  // ordering by time_created DESC keeps the most recent session.
  const sinceMs = Date.now() - 24 * 60 * 60 * 1000;
  const esc = String(projectRoot).replace(/'/g, "''");
  const union = candidates
    .map((t) => `SELECT id, time_created FROM ${t} WHERE directory = '${esc}' AND time_created >= ${sinceMs}`)
    .join(" UNION ALL ");
  const sql = `SELECT id FROM (${union}) ORDER BY time_created DESC LIMIT 1`;
  let raw;
  try {
    raw = execFileSync("sqlite3", [resolved, sql], { encoding: "utf-8" });
  } catch {
    return null;
  }
  const id = String(raw ?? "").trim();
  return id || null;
}

// Table-name probe so the queries below can serve both opencode store
// generations: 2.x stores assistant messages in session_message (type
// column, seq ordering); 1.x — the factory image pins opencode-ai@1.18.16
// — stores role inside message.data with assistant text in part.data
// (PR #132 review).
function opencodeTables(dbPath) {
  let raw;
  try {
    raw = execFileSync("sqlite3", [dbPath, "SELECT name FROM sqlite_master WHERE type = 'table'"], { encoding: "utf-8" });
  } catch {
    return new Set();
  }
  return new Set(String(raw ?? "").trim().split("\n").map((s) => s.trim()).filter(Boolean));
}

// Default opencode sqlite lookup: assistant message rows for one session id.
// dbPath defaults to the well-known local store location.
function defaultSessionQuery(dbPath, sessionId) {
  const resolved =
    dbPath ??
    join(homedir() ?? "~", ".local", "share", "opencode", "opencode.db");
  const esc = String(sessionId).replace(/'/g, "''");
  const tables = opencodeTables(resolved);
  let sql;
  // Probe order matters: opencode 1.18.16 creates session_message (migration
  // 20260427172553) but writes `opencode run` messages to message+part, so
  // session_message's presence alone does not mean 2.x. 1.x is the only
  // generation with message+part, so check it first (PR #132 re-review).
  if (tables.has("message") && tables.has("part")) {
    // 1.x store: assistant texts are part rows joined to assistant messages.
    sql = `SELECT part.data AS data FROM part JOIN message ON part.message_id = message.id WHERE part.session_id = '${esc}' AND json_extract(message.data, '$.role') = 'assistant' AND json_extract(part.data, '$.type') = 'text' ORDER BY part.time_created DESC, part.id DESC LIMIT 4000`;
  } else if (tables.has("session_message")) {
    // 2.x store: assistant messages with a type column and seq ordering.
    sql = `SELECT data FROM session_message WHERE session_id = '${esc}' AND type = 'assistant' ORDER BY seq DESC LIMIT 4000`;
  } else if (tables.has("message")) {
    sql = `SELECT data FROM message WHERE session_id = '${esc}' AND json_extract(data, '$.role') = 'assistant' ORDER BY time_created DESC, id DESC LIMIT 4000`;
  } else {
    return [];
  }
  let raw;
  try {
    raw = execFileSync("sqlite3", ["-json", resolved, sql], { encoding: "utf-8" });
  } catch {
    return [];
  }
  if (!raw.trim()) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  return (Array.isArray(parsed) ? parsed : []).map((r) => {
    try {
      return JSON.parse(r.data);
    } catch {
      return null;
    }
  }).filter(Boolean);
}

// Per-step transcript producer (ADR-548, post-step cadence): capture-time
// redacted stdout + session dump into steps/<step>.{stdout.log,session.jsonl}
// and index both in trace/artifacts.json with git-ref:// URIs. Fail-soft:
// every failure path returns {ok:true} (with capped/skipped flags) so a
// producer failure never fails the step or run. No S3 changes (ref-first).
export async function recordStepTranscript(runDir, stepId, { stdout = "", sessionDump = null } = {}) {
  try {
    const paths = transcriptPaths(runDir, stepId);
    const manifestNow = (() => {
      try {
        return JSON.parse(readFileSync(tracePaths(runDir).manifest, "utf-8"));
      } catch {
        return null;
      }
    })();
    if (manifestNow?.retention_class === "trimmed") return { ok: true, skipped: true, reason: "trimmed" };
    if (transcriptBytesUsed(runDir) >= TRANSCRIPT_MAX_REF_BYTES) {
      markTrimmed(runDir);
      return { ok: true, skipped: true, reason: "ref-cap" };
    }
    const cleanStdout = String(stdout ?? "");
    if (Buffer.byteLength(cleanStdout, "utf-8") > TRANSCRIPT_MAX_FILE_BYTES) {
      markTrimmed(runDir);
      return { ok: true, skipped: true, capped: true, reason: "stdout-cap" };
    }
    mkdirSync(paths.dir, { recursive: true });
    // Capture-time redaction (ADR-478): secrets never enter the ref even
    // transiently. A redactor failure stops capture, never the step.
    let redStdout;
    try {
      redStdout = redactDeep(cleanStdout);
    } catch {
      return { ok: true, skipped: true, reason: "redact-failed" };
    }
    try {
      const projected = transcriptBytesUsed(runDir) + Buffer.byteLength(redStdout, "utf-8");
      if (projected > TRANSCRIPT_MAX_REF_BYTES) {
        markTrimmed(runDir);
        return { ok: true, skipped: true, capped: true, reason: "ref-cap" };
      }
      writeFileSync(paths.stdoutLog, redStdout);
      // I3: index the stdout leg now — a later session-leg cap returns early
      // and must not leave the on-disk stdout leg unindexed.
      try {
        recordArtifact(runDir, { path: `steps/${paths.safeStepId}.stdout.log`, media_type: "text/plain", storage_uri: `git-ref://steps/${paths.safeStepId}.stdout.log`, storage: "git-ref", retention_class: "transcript", sensitivity: "redacted", producing_event: "step_completed" });
      } catch {}
    } catch {
      return { ok: true, skipped: true, reason: "stdout-write-failed" };
    }
    // Session leg: failures write an empty file, never fail the step.
    // Size check BEFORE redaction: the URL-credentials regex cost grows with
    // input length, so cap raw text first (stdout leg already does this).
    let rows = [];
    if (typeof sessionDump === "function") {
      try {
        rows = (await sessionDump()) ?? [];
      } catch {
        rows = [];
      }
    }
    try {
      let rawLen = 0;
      for (const row of rows) {
        const texts =
          row && typeof row === "object" && "text" in row
            ? [row.text]
            : extractAssistantTexts(row);
        for (const x of texts) {
          if (typeof x === "string" && x) {
            rawLen += Buffer.byteLength(x, "utf-8");
            if (rawLen > TRANSCRIPT_MAX_FILE_BYTES) {
              markTrimmed(runDir);
              return { ok: true, skipped: true, capped: true, reason: "session-cap" };
            }
          }
        }
      }
    } catch {
      return { ok: true, skipped: true, reason: "session-write-failed" };
    }
    let sessionText = "";
    try {
      const lines = [];
      for (const row of rows) {
        const texts =
          row && typeof row === "object" && "text" in row
            ? [row.text]
            : extractAssistantTexts(row);
        for (const t of texts) {
          if (typeof t === "string" && t) lines.push(JSON.stringify({ text: redactDeep(t) }));
        }
      }
      sessionText = lines.length ? lines.join("\n") + "\n" : "";
    } catch {
      sessionText = "";
    }
    try {
      if (Buffer.byteLength(sessionText, "utf-8") > TRANSCRIPT_MAX_FILE_BYTES) {
        // Fail-hard per ADR-548: stop capture, mark trimmed. The stdout leg
        // is already written + indexed above — one oversize leg must not nuke both.
        markTrimmed(runDir);
        return { ok: true, skipped: true, capped: true, reason: "session-cap" };
      }
      const projected = transcriptBytesUsed(runDir) + Buffer.byteLength(sessionText, "utf-8");
      if (projected > TRANSCRIPT_MAX_REF_BYTES) {
        markTrimmed(runDir);
        return { ok: true, skipped: true, capped: true, reason: "ref-cap" };
      }
      // 299 step 1: index the live legs (best-effort, empty-safe — empty
      // session skips the file leg the same way). Missing files throw
      // inside recordArtifact; swallowed, never the step.
      for (const [name, media] of [[memPaths(runDir, stepId).memJsonl, "application/jsonl"], [memPaths(runDir, stepId).eventsJsonl, "application/jsonl"]]) {
        try {
          if (existsSync(name)) {
            const rel = `steps/${paths.safeStepId}.${name.endsWith(".mem.jsonl") ? "mem.jsonl" : "events.jsonl"}`;
            recordArtifact(runDir, { path: rel, media_type: media, storage_uri: `git-ref://${rel}`, storage: "git-ref", retention_class: "transcript", sensitivity: "redacted", producing_event: "step_completed" });
          }
        } catch {}
      }
      // Skip indexing empty session files (I1: no session id / other agents):
      // a 0-byte session.jsonl that never fired is not a transcript artifact.
      if (sessionText.length === 0) {
        return { ok: true, skipped: true, reason: "empty-session" };
      }
      writeFileSync(paths.sessionJsonl, sessionText);
      // Session leg indexed only when non-empty; stdout was indexed at write.
      try {
        recordArtifact(runDir, { path: `steps/${paths.safeStepId}.session.jsonl`, media_type: "application/jsonl", storage_uri: `git-ref://steps/${paths.safeStepId}.session.jsonl`, storage: "git-ref", retention_class: "transcript", sensitivity: "redacted", producing_event: "step_completed" });
      } catch {}

    } catch {
      return { ok: true, skipped: true, reason: "session-write-failed" };
    }
    return { ok: true };
  } catch {
    return { ok: true, skipped: true };
  }
}

export function recordArtifact(runDir, artifact = {}) {
  const paths = tracePaths(runDir);
  mkdirSync(paths.dir, { recursive: true });

  let doc;
  if (existsSync(paths.artifacts)) {
    try {
      doc = JSON.parse(readFileSync(paths.artifacts, "utf-8"));
    } catch {
      doc = { schema_version: TRACE_SCHEMA_VERSION, artifacts: [] };
    }
  } else {
    doc = { schema_version: TRACE_SCHEMA_VERSION, artifacts: [] };
  }
  if (!Array.isArray(doc.artifacts)) doc.artifacts = [];

  const entry = { ...artifact };
  if (entry.content_sha256 !== undefined) {
    if (!SHA256_RE.test(String(entry.content_sha256))) {
      throw new Error("artifact content_sha256 must be a 64-character lowercase hex sha256 digest");
    }
  } else if (entry.path) {
    const abs = isAbsolute(entry.path) ? entry.path : join(runDir, entry.path);
    const bytes = readFileSync(abs);
    entry.content_sha256 = sha256Hex(bytes);
    entry.size = bytes.length;
  } else {
    throw new Error("artifact requires content_sha256 or path");
  }

  if (!Number.isInteger(entry.size) || entry.size < 0) {
    throw new Error("artifact size must be a non-negative integer");
  }
  if (entry.storage !== undefined) {
    if (!STORAGE_SCHEMES.includes(entry.storage)) {
      throw new Error(`artifact storage must be one of: ${STORAGE_SCHEMES.join(", ")}`);
    }
  }
  if (entry.truncated !== undefined) {
    if (typeof entry.truncated !== "boolean") {
      throw new Error("artifact truncated must be a boolean");
    }
  }
  if (entry.original_size !== undefined) {
    if (!Number.isInteger(entry.original_size) || entry.original_size < 0) {
      throw new Error("artifact original_size must be a non-negative integer");
    }
  }
  for (const field of ARTIFACT_FIELDS) {
    if (field === "storage") continue; // storage is optional
    if (typeof entry[field] !== "string" || entry[field].trim() === "") {
      throw new Error(`artifact ${field} is required`);
    }
  }

  entry.created_at = nowIso();
  const redacted = redactDeep(entry);
  const prior = doc.artifacts.findIndex((a) => a && a.path === redacted.path);
  if (prior >= 0) doc.artifacts[prior] = redacted;
  else doc.artifacts.push(redacted);
  writeJson(paths.artifacts, doc);
  return entry;
}

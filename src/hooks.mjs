// Hooks layer — generates per-hook native hook configs from a skills repo's
// `.hooks.json` manifest (`.events.json` is a deprecated alias).
//
// Architecture (spec-kit model, ported to Node):
//   .hooks.json → resolve hooks → generate native hook entries →
//   dispatcher.mjs (shipped to project) → stdout → agent context injection
//
// Two execution paths in the dispatcher (both first-class):
//   - Script path (spec-kit): skill has `scripts:` → run script → stdout
//   - Body path (superpowers): no scripts → output skill body → stdout

import { readFileSync, writeFileSync, mkdirSync, existsSync, lstatSync, realpathSync, rmSync } from "node:fs";
import { join, dirname, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import {
  HOOK_AGENTS,
  HOOK_MARKER,
  DISPATCHER_REL,
  GENERATED_TEXT,
  SOURCE_MARKER,
  resolveEnvelope,
} from "./registry.mjs";
import { parseFrontmatter } from "./frontmatter.mjs";

const MARKER = `${GENERATED_TEXT}; ${SOURCE_MARKER} adlc-hooks`;
// Legacy marker — generated configs before the rename carry `adlc-events`.
// Teardown still recognizes it so old installs clean up without residue.
const LEGACY_MARKER = `${GENERATED_TEXT}; ${SOURCE_MARKER} adlc-events`;

// Legacy opencode plugin path — pre-rename installs wrote here. Install and
// teardown remove it when it carries our marker (MARKER or LEGACY_MARKER)
// so upgrades never leave a stale plugin that double-fires hooks.
const LEGACY_OPENCODE_PLUGIN = ".opencode/plugins/adlc-skills-events.ts";

function hasOurMarker(content) {
  return content.includes(MARKER) || content.includes(LEGACY_MARKER);
}

// Remove the legacy opencode plugin file when it exists and carries our
// marker. User-crafted files (no marker) are never touched. Returns true
// when a file was removed.
function removeLegacyOpenCodePlugin(projectRoot) {
  const legacyPath = join(projectRoot, LEGACY_OPENCODE_PLUGIN);
  if (!existsSync(legacyPath)) return false;
  try {
    validateSafeDestination(legacyPath, projectRoot);
  } catch {
    return false; // symlinked-redirect: leave it for the operator (spec-kit R3)
  }
  let content;
  try {
    content = readFileSync(legacyPath, "utf-8");
  } catch {
    return false; // unreadable: leave it alone (spec-kit #3861)
  }
  if (!hasOurMarker(content)) return false;
  rmSync(legacyPath);
  return true;
}

// ── Dispatcher installation ─────────────────────────────────────────────

export function getDispatcherContent() {
  return readFileSync(join(dirname(fileURLToPath(import.meta.url)), "dispatcher.mjs"), "utf-8");
}

export function installDispatcher(projectRoot) {
  const targetDir = join(projectRoot, ".agents");
  mkdirSync(targetDir, { recursive: true });
  const target = join(targetDir, "dispatcher.mjs");

  // Safe-destination validation (spec-kit #12): reject symlinked-ancestor paths.
  validateSafeDestination(target, projectRoot);

  writeFileSync(target, getDispatcherContent(), "utf-8");
  return target;
}

// ── .hooks.json discovery (.events.json deprecated) ─────────────────────
// Canonical manifest is `.hooks.json` with a top-level `hooks` key.
// `.events.json` with a top-level `events` key still reads (deprecated,
// removed in v3); `.hooks.json` wins when both exist.

function readManifestFile(manifestPath, warnLabel) {
  if (!existsSync(manifestPath)) return null;
  try {
    const raw = readFileSync(manifestPath, "utf-8");
    if (raw.includes("\uFFFD")) {
      // Non-UTF-8 manifest (spec-kit #3900): Node's utf-8 decode never throws,
      // it substitutes U+FFFD — detect it and skip with a warning instead of
      // silently dropping hooks or crashing on mojibake JSON.
      console.warn(`adlc-cli: ${manifestPath} is not valid UTF-8 — skipping ${warnLabel}`);
      return null;
    }
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function normalizeManifest(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (data.hooks && typeof data.hooks === "object") return data;
  if (data.events && typeof data.events === "object") {
    return { ...data, hooks: data.events };
  }
  return data;
}

export function readLocalHooksManifest(sourcePath) {
  return (
    normalizeManifest(readManifestFile(join(sourcePath, ".hooks.json"), "hooks")) ??
    normalizeManifest(readManifestFile(join(sourcePath, ".events.json"), "hooks"))
  );
}

/** @deprecated Use readLocalHooksManifest. */
export function readLocalEventsManifest(sourcePath) {
  return readLocalHooksManifest(sourcePath);
}

export async function fetchHooksManifest(source) {
  // Local path (., ./, ../, /)
  if (source === "." || source.startsWith("./") || source.startsWith("/") || source.startsWith("../")) {
    return readLocalHooksManifest(source);
  }

  // GitHub shorthand: owner/repo
  if (/^[\w.-]+\/[\w.-]+$/.test(source)) {
    return (
      normalizeManifest(await fetchGitHubRaw(source, "HEAD", ".hooks.json")) ??
      normalizeManifest(await fetchGitHubRaw(source, "HEAD", ".events.json"))
    );
  }

  // Full GitHub URL: https://github.com/owner/repo
  // (http:// is warn-and-continued: the fetch below always rebuilds an
  // https:// raw URL, so transport stays encrypted — the operator is told).
  const ghMatch = source.match(/^(https?):\/\/github\.com\/([\w.-]+\/[\w.-]+)/);
  if (ghMatch && ghMatch[1] === "http") {
    console.warn(`Warning: hooks source uses plaintext http (fetching over https instead): ${source}`);
  }
  if (ghMatch) {
    return (
      normalizeManifest(await fetchGitHubRaw(ghMatch[2], "HEAD", ".hooks.json")) ??
      normalizeManifest(await fetchGitHubRaw(ghMatch[2], "HEAD", ".events.json"))
    );
  }

  // Bare local directory name (e.g., "adlc-team-skills").
  // The skills CLI falls back to { type: "git", url: source } for inputs that
  // match no URL/shorthand pattern, and git treats bare names as local paths
  // (git clone <dir>). Probe for a local .hooks.json so hooks aren't
  // silently dropped when the source is a local directory clone.
  if (existsSync(source)) {
    return readLocalHooksManifest(source);
  }

  return null;
}

/** @deprecated Use fetchHooksManifest. */
export async function fetchEventsManifest(source) {
  return fetchHooksManifest(source);
}

async function fetchGitHubRaw(ownerRepo, ref, file) {
  const url = `https://raw.githubusercontent.com/${ownerRepo}/${ref}/${file}`;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const raw = await res.text();
    if (raw.includes("\uFFFD")) {
      // Same non-UTF-8 guard as readLocalHooksManifest (spec-kit #3900).
      console.warn(`adlc-cli: ${url} is not valid UTF-8 — skipping events`);
      return null;
    }
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// ── Skill dependency closure (.skills-deps.json) ────────────────────────────
// Selective installs (`--skill X`) install exactly X. Borrowers that reference
// a canonical helper in another skill declare it in the source repo's
// .skills-deps.json so installers can auto-include the closure:
//   { "requires": { "architect-implement": ["architect-clarify"], ... } }
// Unknown skills, missing manifests, and cycles all degrade to the plain
// selection (fail-open); callers always get a usable list or null (all).

export async function fetchSkillsDeps(source) {
  const FILENAME = ".skills-deps.json";
  const parse = (raw) => {
    try {
      const data = JSON.parse(raw);
      if (!data || typeof data !== "object" || Array.isArray(data)) return null;
      return data;
    } catch {
      return null;
    }
  };
  // Mirror fetchHooksManifest source handling: local path, GitHub
  // shorthand, full GitHub URL, bare local directory name.
  if (source === "." || source.startsWith("./") || source.startsWith("/") || source.startsWith("../")) {
    try {
      return parse(readFileSync(join(source, FILENAME), "utf-8"));
    } catch {
      return null;
    }
  }
  if (/^[\w.-]+\/[\w.-]+$/.test(source)) {
    return await fetchGitHubRaw(source, "HEAD", FILENAME);
  }
  const ghMatch = source.match(/^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)/);
  if (ghMatch) {
    return await fetchGitHubRaw(ghMatch[1], "HEAD", FILENAME);
  }
  try {
    if (existsSync(source)) {
      return parse(readFileSync(join(source, FILENAME), "utf-8"));
    }
  } catch {
    return null;
  }
  return null;
}

export function expandSkillSelection(depsManifest, skillFilter) {
  if (!skillFilter || skillFilter === "*") return null;
  const selected = Array.isArray(skillFilter) ? [...skillFilter] : [skillFilter];
  const requires = (depsManifest && depsManifest.requires) || {};
  const seen = new Set();
  const out = [];
  const queue = [...selected];
  while (queue.length > 0) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    const deps = requires[name];
    if (Array.isArray(deps)) {
      for (const dep of deps) {
        if (typeof dep === "string" && !seen.has(dep)) queue.push(dep);
      }
    }
  }
  return out;
}

// ── Hook resolution ─────────────────────────────────────────────────────
// Accepts both `manifest.hooks` (canonical) and `manifest.events`
// (deprecated alias) so callers can pass either manifest shape.

function manifestHooks(manifest) {
  if (!manifest) return null;
  if (manifest.hooks && typeof manifest.hooks === "object") return manifest.hooks;
  if (manifest.events && typeof manifest.events === "object") return manifest.events;
  return null;
}

export function resolveHooks(manifest, agentConfig) {
  const hooks = manifestHooks(manifest);
  if (!hooks) return {};
  if (!agentConfig) return {};

  const resolved = {};
  for (const [canonicalEvent, handlers] of Object.entries(hooks)) {
    const nativeEvent = agentConfig.canonical_to_native[canonicalEvent];
    if (!nativeEvent) continue; // agent doesn't support this event (null = skip)

    const handlerList = Array.isArray(handlers) ? handlers : [handlers];
    resolved[canonicalEvent] = handlerList.filter((h) => h && h.skill).map((h) => ({
      skill: h.skill,
      description: h.description || "",
      timeout: h.timeout || 60,
      matcher: h.matcher || null,
      // pre_tool_use blocking semantics (Layer 5): "log-only" (default) only
      // records verdicts; "enforce" blocks the tool call on deny. Any other
      // value falls back to log-only (fail-open rollout default).
      //
      // Contract reminder for handler generators: the guard script exits 1
      // on deny with exactly one verdict line on stdout, so a deny verdict
      // only exists on the failed child's captured stdout — handlers must
      // recover it from the runEvent error (_guardOut), not from a returned
      // string. No verdict at all is an infra failure: fail-open attended,
      // fail-closed unattended (ADLC_RUN_ID set).
      mode: h.mode === "enforce" ? "enforce" : "log-only",
      nativeEvent,
    }));
  }
  return resolved;
}

// ── Native hook config generation ───────────────────────────────────────

export function installHooks(agentKey, projectRoot, resolvedEvents, agentSkillsDir) {
  const agentConfig = HOOK_AGENTS[agentKey];
  if (!agentConfig) return null;

  if (Object.keys(resolvedEvents).length === 0) {
    // Empty resolved map: strip prior hooks (spec-kit #3).
    return agentConfig.format === "antigravity-json"
      ? removeAntigravityHooks(agentKey, projectRoot)
      : removeNativeEventHooks(agentKey, projectRoot);
  }

  switch (agentConfig.format) {
    case "ts-plugin":
      return generateOpenCodePlugin(agentKey, projectRoot, resolvedEvents, agentSkillsDir, agentConfig);
    case "json-nested":
      return generateJsonNested(agentKey, projectRoot, resolvedEvents, agentSkillsDir, agentConfig);
    case "copilot-json":
      return generateCopilotJson(projectRoot, resolvedEvents, agentSkillsDir, agentConfig);
    case "toml":
      return generateToml(projectRoot, resolvedEvents, agentSkillsDir, agentConfig, agentKey);
    case "json-root-nested":
      return generateJsonRootNested(projectRoot, resolvedEvents, agentSkillsDir, agentConfig, agentKey);
    case "antigravity-json":
      return generateAntigravityJson(projectRoot, resolvedEvents, agentSkillsDir, agentConfig, agentKey);
    default:
      return null;
  }
}

// ── opencode: TypeScript plugin ─────────────────────────────────────────

function generateOpenCodePlugin(agentKey, projectRoot, resolvedEvents, skillsDir, agentConfig) {
  const v1Entries = buildOpenCodeHooks(resolvedEvents, skillsDir, agentConfig);
  const v2SetupBody = buildOpenCodeV2Setup(resolvedEvents, agentConfig);
  // The shared _guardAct helper is generated with its enforce branches only
  // when a pre_tool_use handler runs in enforce mode — a log-only rollout
  // plugin contains no blocking code path at all.
  const anyEnforce = (resolvedEvents.pre_tool_use || []).some((h) => h && h.mode === "enforce");

  const content = `// ${MARKER} — do not edit
// Hybrid opencode 1.x (>=1.18.29 object entrypoints) + 2.x plugin.
// V1 calls server(), V2 calls setup() via Plugin.define. Dispatcher contract
// (node .agents/dispatcher.mjs <event> <skill> <dir> <timeout>) is shared.
import { Plugin } from "@opencode/plugin"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { statSync } from "node:fs"

let DISPATCHER = ""
let SKILLS_DIR = ${JSON.stringify(skillsDir)}

// Cache for session_start handlers — messages.transform (V1) fires on every
// step and the V2 context hook fires on every model request, but the script
// output is stable for the session. Keyed by skill name so multiple
// session_start handlers each get their own cache.
const _sessionStartCache: Record<string, string> = {}

// Track init-options.json state so the cache invalidates when team-setup
// creates/modifies/deletes the config (e.g., unconfigured → configured).
let _sessionStartState: { exists: boolean; mtime: number } = { exists: false, mtime: 0 }

// Pending file.edited nudge (e.g. a clarify-skill suggestion after a decision
// draft was written). Stashed by the file.edited subscription, drained into
// context by the next session hook pass.
let _pendingNudge = ""

function runEvent(command: string, event: string, timeoutSec: number, payload: string = ""): string {
  try {
    const result = execFileSync("node", [DISPATCHER, event, command, SKILLS_DIR, String(timeoutSec)], {
      input: payload,
      encoding: "utf-8",
      timeout: (timeoutSec + 5) * 1000,
    })
    return result
  } catch (e) {
    const err = new Error("adlc event " + command + " (" + event + ") failed: " + (e as Error).message)
    // Preserve the child's captured streams on the wrapper error: the guard
    // exits 1 on deny with its verdict line on stdout, and pre_tool_use
    // handlers recover the verdict from here (_guardOut). Without this the
    // deny verdict is lost and enforcement silently fails open.
    ;(err as any).stdout = (e as any).stdout
    ;(err as any).stderr = (e as any).stderr
    throw err
  }
}

// Serialize a pre_tool_use tool call for the dispatcher stdin (Layer 5):
// {"tool":..., "path":..., "command":..., "attended":<ADLC_RUN_ID absent>}.
function _callJson(_input: any): string {
  try {
    const args = _input?.tool?.arguments ?? _input?.arguments ?? {}
    const tool = _guardTool(_input?.tool ?? _input?.toolName)
    return JSON.stringify({
      tool,
      path: args.filePath ?? args.path ?? "",
      command: args.command ?? "",
      attended: !process.env.ADLC_RUN_ID,
    })
  } catch {
    return "{}"
  }
}

// Serialize a V2 tool hook event for the dispatcher stdin (Layer 5). V2
// events are {tool, input, sessionID, ...}; input carries the tool's own
// arguments (filePath for write/edit, command for shell).
function _callJsonV2(event: any): string {
  try {
    const input = event?.input ?? event?.tool?.arguments ?? event?.arguments ?? {}
    return JSON.stringify({
      tool: _guardTool(event?.tool),
      path: input.filePath ?? input.path ?? "",
      command: input.command ?? "",
      attended: !process.env.ADLC_RUN_ID,
    })
  } catch {
    return "{}"
  }
}

// Normalize an opencode tool id to the guard contract's vocabulary
// (write|edit|bash): opencode v2 names the shell tool "shell" and ships a
// "patch" write-like tool; map both so policy clauses keep matching.
function _guardTool(toolRaw: any): string {
  const t = typeof toolRaw === "string" ? toolRaw : (toolRaw && typeof toolRaw.tool === "string" ? toolRaw.tool : "unknown")
  return t === "shell" ? "bash" : t === "patch" ? "edit" : t
}

// Recover the guard's verdict text from a runEvent return value or from a
// failed execFileSync error. The guard exits 1 on deny with the verdict on
// stdout, so a deny verdict exists ONLY on the error's captured stdout —
// handlers that parse just the return value never see one.
function _guardOut(ctx: any, e?: any): string {
  const direct = typeof ctx === "string" ? ctx.trim() : ""
  if (direct) return direct
  const captured = e && typeof (e as any).stdout === "string" ? (e as any).stdout : ""
  return captured.trim()
}

// Parse a verdict line into its decision parts. The guard contract is
// exactly one JSON verdict line ({decision: "allow"|"warn"|"deny", ...});
// missing or malformed non-deny output is an infra failure (valid: false —
// handled by _guardAct's no-verdict branch).
function _guardDeny(out: string): { valid: boolean; deny: boolean; record: string; reason: string } {
  const trimmed = out.trim()
  if (!trimmed) return { valid: false, deny: false, record: "", reason: "" }
  try {
    const v = JSON.parse(trimmed)
    if (v && typeof v === "object" && (v.decision === "allow" || v.decision === "warn" || v.decision === "deny")) {
      return {
        valid: true,
        deny: v.decision === "deny",
        record: typeof v.record === "string" ? v.record : "",
        reason: typeof v.reason === "string" ? v.reason : "",
      }
    }
  } catch {}
  if (/"decision"\\s*:\\s*"deny"/.test(trimmed)) {
    return { valid: true, deny: true, record: "", reason: "" }
  }
  return { valid: false, deny: false, record: "", reason: "" }
}

// Mode-aware verdict action shared by the V1/V2 pre_tool_use handlers.
// enforce: deny verdicts throw — opencode converts a tool-hook throw into a
// Tool.Error and the call never executes. log-only: denials surface on
// stderr and never block (fail-open rollout default). A run with NO valid
// verdict (dispatcher crash/timeout/corrupt output) — or a non-zero exit
// whose stdout did NOT explicitly deny (e.g. crash after printing "allow")
// — is fail-open attended/log-only and fail-closed unattended when enforcing.
${anyEnforce ? `function _guardAct(out: string, isEnforce: boolean, hookLabel: string, failed: boolean = false): { valid: boolean; deny: boolean } {
  const d = _guardDeny(out)
  if (d.deny && isEnforce) {
    throw new Error("memory-guard deny" + (d.record ? \` [\${d.record}]\` : "") + (d.reason ? \`: \${d.reason}\` : ""))
  }
  if (!d.valid || (failed && !d.deny)) {
    const modeNote = isEnforce && process.env.ADLC_RUN_ID ? "closed unattended" : process.env.ADLC_RUN_ID ? "open log-only" : "open attended"
    console.error("adlc " + hookLabel + " hook failed: no verdict from guard (fail-" + modeNote + ")")
    if (isEnforce && process.env.ADLC_RUN_ID) {
      throw new Error("memory-guard deny [guard-unreachable]: policy guard returned no verdict while unattended (ADLC_RUN_ID set)")
    }
    return { valid: false, deny: false }
  }
  if (d.deny) console.error("adlc policy denial (log-only):", out)
  return { valid: true, deny: d.deny }
}` : `function _guardAct(out: string, isEnforce: boolean, hookLabel: string, failed: boolean = false): { valid: boolean; deny: boolean } {
  const d = _guardDeny(out)
  // Log-only rollout: nothing ever blocks — the enforce branches are
  // generated only when a pre_tool_use handler runs in enforce mode.
  if (d.deny) console.error("adlc policy denial (log-only):", out)
  else if (!d.valid || failed) console.error("adlc " + hookLabel + " hook failed: no verdict from guard (fail-" + (process.env.ADLC_RUN_ID ? "open log-only" : "open attended") + ")")
  return { valid: d.valid && !failed, deny: d.deny }
}`}

// Drain the pending nudge into the last user message (V1 shape). Called at
// the TOP of messages.transform — before the session_start early-return
// guard, which returns on every step after the first injection and would
// otherwise strand a mid-session nudge forever.
function _drainPendingNudge(output: { messages: any[] }): void {
  if (!_pendingNudge) return
  const nudge = _pendingNudge
  _pendingNudge = ""
  let lastUser: any = undefined
  for (const m of output.messages) {
    if (m.info && m.info.role === "user") lastUser = m
  }
  if (!lastUser || !lastUser.parts.length) return
  if (lastUser.parts.some((p: any) => p.type === "text" && p.text.includes("[pending-drafts]"))) return
  const ref = lastUser.parts[0]
  lastUser.parts.unshift({ ...ref, type: "text", text: nudge })
}

// Drain the pending nudge into V2 model-request system instructions.
function _drainPendingNudgeV2(event: { system?: any[] }): void {
  if (!_pendingNudge) return
  const nudge = _pendingNudge
  _pendingNudge = ""
  event.system ??= []
  const texts = event.system.map((s: any) => (typeof s === "string" ? s : (s.text ?? "")))
  if (texts.some((t: string) => t.includes("[pending-drafts]"))) return
  event.system.push({ type: "text", text: nudge })
}

// Clear the session_start cache — one helper for every invalidation path
// (init-options change, emitted file edit) so neither path drifts.
function _invalidateSessionStartCache(): void {
  for (const k of Object.keys(_sessionStartCache)) delete _sessionStartCache[k]
}

// Replace the previously injected session_start text in-place. Matches only
// the exact cached string we injected (not any block containing the marker),
// so unrelated EXTREMELY_IMPORTANT content is never overwritten.
function _replaceInjectedTextV1(firstUser: any, oldText: string, newText: string): boolean {
  for (const p of firstUser.parts) {
    if (p.type === "text" && p.text === oldText) {
      p.text = newText
      return true
    }
  }
  return false
}

// Same replacement for the V2 model-request shape (string or {text} parts).
function _replaceInjectedTextV2(system: any[], oldText: string, newText: string): boolean {
  for (let i = 0; i < system.length; i++) {
    const s = system[i]
    if (typeof s === "string") {
      if (s === oldText) {
        system[i] = newText
        return true
      }
    } else if (s && typeof s === "object" && s.text === oldText) {
      s.text = newText
      return true
    }
  }
  return false
}

function _checkSessionStartState(): void {
  let _exists = false, _mtime = 0
  try { const st = statSync(".adlc/init-options.json"); _exists = true; _mtime = st.mtimeMs } catch {}
  const _stateChanged = _exists !== _sessionStartState.exists || _mtime !== _sessionStartState.mtime
  if (_stateChanged) {
    _invalidateSessionStartCache()
    _sessionStartState = { exists: _exists, mtime: _mtime }
  }
}

export default {
  ...Plugin.define({
    id: "adlc-skills-hooks",
    async setup(ctx) {
      const directory = ctx.location?.directory ?? process.cwd()
      DISPATCHER = resolve(directory, ".agents", "dispatcher.mjs")
${v2SetupBody}
    },
  }),
  async server(ctx: any = {}) {
    const directory = ctx.directory ?? process.cwd()
    DISPATCHER = resolve(directory, ".agents", "dispatcher.mjs")
    return {
${v1Entries}
    }
  },
}
`;

  const target = join(projectRoot, agentConfig.config_file);
  validateSafeDestination(target, projectRoot);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, "utf-8");
  // Upgrade path: a pre-rename install left the legacy filename behind —
  // remove it (marker-gated) so two plugins never double-fire hooks.
  if (agentKey === "opencode") removeLegacyOpenCodePlugin(projectRoot);
  return { path: agentConfig.config_file, merged: false };
}

// Exported for tests: removes the legacy opencode plugin when marker-gated.
export function pruneLegacyOpenCodePlugin(projectRoot) {
  return removeLegacyOpenCodePlugin(projectRoot);
}

// V2 setup body: register ctx.session/ctx.tool hooks + ctx.event subscription
// per resolved canonical event. Mirrors the V1 mapping:
//   session_start      → ctx.session.hook("context") (V1: messages.transform)
//   user_prompt_submit → ctx.session.hook("prompt")   (V1: chat.message)
//   pre_tool_use       → ctx.tool.hook("execute.before")
//   post_tool_use      → ctx.tool.hook("execute.after")
//   file_edited        → ctx.event.subscribe() stash + drain in context hook
//     (V1: "event" subscription stash + drain in messages.transform).
// Emitted file edits also invalidate the session_start cache, so the next
// context pass re-runs boot (fresh counts after new drafts) and replaces the
// exact previously injected text instead of duplicating it.
//   session_end        → event.subscribe() session.deleted side-effect
//                        (native session-end equivalent; dispatcher runs scripts only)
function buildOpenCodeV2Setup(resolvedEvents, agentConfig) {
  const lines = [];
  const fileEditedRuns = [];
  const sessionDeletedRuns = [];
  let hasContext = false;

  for (const [canonicalEvent, handlers] of Object.entries(resolvedEvents)) {
    const nativeEvent = agentConfig.canonical_to_native[canonicalEvent];
    for (const h of handlers) {
      if (nativeEvent === "experimental.chat.messages.transform") {
        hasContext = true;
        lines.push(`      await ctx.session.hook("context", (event: any) => {
        try {
          _drainPendingNudgeV2(event)
          _checkSessionStartState()
          const _key = ${JSON.stringify(h.skill)}
          const _wasCached = _key in _sessionStartCache
          const _oldText = _wasCached ? _sessionStartCache[_key] : ""
          if (!_wasCached) {
            _sessionStartCache[_key] = runEvent(_key, ${JSON.stringify(canonicalEvent)}, ${h.timeout})
          }
          let ctxText = _sessionStartCache[_key]
          if (!ctxText) return
          event.system ??= []
          if (_wasCached) {
            // Refresh: re-run boot for fresh counts and replace the exact
            // previously injected text (matched by identity, not by marker,
            // so unrelated EXTREMELY_IMPORTANT content is never touched).
            // Falls through to push when the old text is gone (fresh start).
            const _fresh = runEvent(_key, ${JSON.stringify(canonicalEvent)}, ${h.timeout})
            if (_fresh && _fresh !== _oldText && _replaceInjectedTextV2(event.system, _oldText, _fresh)) {
              _sessionStartCache[_key] = _fresh
              return
            }
            if (_fresh) { _sessionStartCache[_key] = _fresh; ctxText = _fresh }
          }
          const texts = event.system.map((s: any) => (typeof s === "string" ? s : (s.text ?? "")))
          if (texts.some((t: string) => t.includes("EXTREMELY_IMPORTANT"))) return
          event.system.push({ type: "text", text: ctxText })
        } catch (e) {
          console.error("adlc context hook failed:", (e as Error).message)
        }
      })`);
      } else if (nativeEvent === "chat.message") {
        lines.push(`      await ctx.session.hook("prompt", (event: any) => {
        try {
          const ctxText = runEvent(${JSON.stringify(h.skill)}, ${JSON.stringify(canonicalEvent)}, ${h.timeout})
          if (!ctxText) return
          event.prompt.text = event.prompt.text ? event.prompt.text + "\\n\\n" + ctxText : ctxText
        } catch (e) {
          console.error("adlc prompt hook failed:", (e as Error).message)
        }
      })`);
      } else if (nativeEvent === "file.edited") {
        fileEditedRuns.push(`          try {
            const nudge = runEvent(${JSON.stringify(h.skill)}, ${JSON.stringify(canonicalEvent)}, ${h.timeout}, JSON.stringify(event))
            if (nudge) _pendingNudge = nudge
            // Any emitted edit may change boot output (new drafts) — drop the
            // session_start cache so the next context pass re-runs and
            // replaces the exact previously injected text.
            _invalidateSessionStartCache()
          } catch (e) {
            console.error("adlc file.edited hook failed:", (e as Error).message)
          }`);
      } else if (nativeEvent === "session.deleted") {
        // session_end has no context-injection path — the session is over.
        // Fire-and-forget dispatcher side-effect (scripts only; e.g. the
        // team-levelup Phase 0 setup that resolves paths/NEXT_CDR).
        sessionDeletedRuns.push(`          try {
            runEvent(${JSON.stringify(h.skill)}, ${JSON.stringify(canonicalEvent)}, ${h.timeout}, JSON.stringify(event))
          } catch (e) {
            console.error("adlc session.deleted hook failed:", (e as Error).message)
          }`);
      } else if (nativeEvent === "tool.execute.before" || nativeEvent === "tool.execute.after") {
        const v2Hook = nativeEvent === "tool.execute.before" ? "execute.before" : "execute.after";
        if (nativeEvent === "tool.execute.before") {
          // Layer 5: the guard exits 1 on deny with its verdict on stdout, so
          // the verdict is recovered from the failed runEvent error's captured
          // stdout (_guardOut). _guardAct throws on deny in enforce mode —
          // opencode converts a tool-hook throw into a Tool.Error and the
          // call never executes — and only logs it in log-only mode. The
          // payload uses _callJsonV2: V2 events are {tool, input, ...} and
          // must be flattened to the dispatcher's flat stdin contract.
          const isEnforce = h.mode === "enforce";
          lines.push(`      await ctx.tool.hook(${JSON.stringify(v2Hook)}, (event: any) => {
        let _out = ""
        let _failed = false
        try {
          _out = runEvent(${JSON.stringify(h.skill)}, ${JSON.stringify(canonicalEvent)}, ${h.timeout}, _callJsonV2(event))
        } catch (e) {
          _failed = true
          _out = _guardOut(undefined, e)
          if (!_out) console.error(${JSON.stringify(`adlc ${v2Hook} hook failed:`)}, (e as Error).message)
        }
        _guardAct(_out, ${isEnforce}, ${JSON.stringify(v2Hook)}, _failed)
      })`);
        } else {
          lines.push(`      await ctx.tool.hook(${JSON.stringify(v2Hook)}, (event: any) => {
        try {
          runEvent(${JSON.stringify(h.skill)}, ${JSON.stringify(canonicalEvent)}, ${h.timeout}, _callJsonV2(event))
        } catch (e) {
          console.error(${JSON.stringify(`adlc ${v2Hook} hook failed:`)}, (e as Error).message)
        }
      })`);
        }
      }
    }
  }

  if (sessionDeletedRuns.length > 0) {
    // session.deleted fires once per session teardown — subscribe in a
    // dedicated loop so session_end never merges into the file.edited stream.
    lines.push(`      void (async () => {
        for await (const event of ctx.event.subscribe()) {
          if ((event as any).type !== "session.deleted") continue
${sessionDeletedRuns.join("\n")}
        }
      })()`);
  }

  if (fileEditedRuns.length > 0) {
    lines.push(`      void (async () => {
        for await (const event of ctx.event.subscribe()) {
          if ((event as any).type !== "file.edited") continue
${fileEditedRuns.join("\n")}
          // Any emitted edit may change boot output (new drafts) — drop the
          // session_start cache so the next context pass re-runs and replaces
          // the exact previously injected text.
          _invalidateSessionStartCache()
        }
      })()`);
    if (!hasContext) {
      // No session_start handler declared — without a context hook nothing
      // would ever drain the nudge. Emit a standalone drainer.
      lines.push(`      await ctx.session.hook("context", (event: any) => {
        try {
          _drainPendingNudgeV2(event)
        } catch (e) {
          console.error("adlc context hook failed:", (e as Error).message)
        }
      })`);
    }
  }

  return lines.join("\n");
}

function buildOpenCodeHooks(resolvedEvents, skillsDir, agentConfig) {
  const entries = [];
  const fileEditedRuns = [];
  const sessionDeletedRuns = [];
  let hasTransform = false;
  for (const [canonicalEvent, handlers] of Object.entries(resolvedEvents)) {
    const nativeEvent = agentConfig.canonical_to_native[canonicalEvent];
    for (const h of handlers) {
      // Different opencode hooks have different output shapes:
      // - experimental.chat.messages.transform: inject into first user message (active instructions)
      // - tool.execute.before/after: output.args (not context injection)
      //
      // Every handler degrades gracefully: runEvent failures are caught and
      // logged, never rethrown, so a broken event can't crash the session.
      if (nativeEvent === "experimental.chat.messages.transform") {
        hasTransform = true;
        entries.push(`    "${nativeEvent}": async (_input, output) => {
      try {
        _drainPendingNudge(output)
        // Invalidate cache when .adlc/init-options.json changes (team-setup ran)
        let _exists = false, _mtime = 0
        try { const st = statSync(".adlc/init-options.json"); _exists = true; _mtime = st.mtimeMs } catch {}
        const _stateChanged = _exists !== _sessionStartState.exists || _mtime !== _sessionStartState.mtime
        if (_stateChanged) {
          _invalidateSessionStartCache()
          _sessionStartState = { exists: _exists, mtime: _mtime }
        }
        const _key = ${JSON.stringify(h.skill)}
        const _wasCached = _key in _sessionStartCache
        const _oldText = _wasCached ? _sessionStartCache[_key] : ""
        if (!_wasCached) {
          _sessionStartCache[_key] = runEvent(_key, ${JSON.stringify(canonicalEvent)}, ${h.timeout})
        }
        let ctx = _sessionStartCache[_key]
        if (!ctx) return
        // Inject into first user message (active instructions, not passive system prompt)
        const firstUser = output.messages.find((m: any) => m.info.role === 'user')
        if (!firstUser || !firstUser.parts.length) return
        if (_wasCached) {
          // Refresh: re-run boot for fresh counts and replace the exact
          // previously injected text (matched by identity, not by marker,
          // so unrelated EXTREMELY_IMPORTANT content is never touched).
          // Falls through to push when the old text is gone (fresh start).
          const _fresh = runEvent(_key, ${JSON.stringify(canonicalEvent)}, ${h.timeout})
          if (_fresh && _fresh !== _oldText && _replaceInjectedTextV1(firstUser, _oldText, _fresh)) {
            _sessionStartCache[_key] = _fresh
            return
          }
          if (_fresh) { _sessionStartCache[_key] = _fresh; ctx = _fresh }
        }
        // Guard: skip if already injected (prevents double-injection on step re-fires)
        if (firstUser.parts.some((p: any) => p.type === 'text' && p.text.includes('EXTREMELY_IMPORTANT'))) return
        const ref = firstUser.parts[0]
        firstUser.parts.unshift({ ...ref, type: 'text', text: ctx })
      } catch (e) {
        console.error("adlc messages.transform hook failed:", (e as Error).message)
      }
    }`);
      } else if (nativeEvent === "chat.message") {
        // Part id must start with "prt" (opencode Identifier brand). Derive it
        // from the last existing part (keeps the brand even if opencode changes
        // its prefix), falling back to "prt_" when output.parts is empty.
        entries.push(`    "${nativeEvent}": async (input, output) => {
      try {
        const ctx = runEvent(${JSON.stringify(h.skill)}, ${JSON.stringify(canonicalEvent)}, ${h.timeout})
        if (!ctx) return
        const base = output.parts[output.parts.length - 1]?.id ?? "prt_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
        output.parts.push({ id: base + ".adlc" + Math.random().toString(36).slice(2, 8), sessionID: input.sessionID, messageID: output.message.id, type: "text", text: ctx, synthetic: true })
      } catch (e) {
        console.error("adlc chat.message hook failed:", (e as Error).message)
      }
    }`);
      } else if (nativeEvent === "file.edited") {
        // file.edited has no named hook key in opencode's plugin API — it is
        // subscribed via the generic `event` handler (plugin dist index.d.ts
        // Hooks.event). Non-empty stdout is stashed in _pendingNudge and
        // drained into the next user message by messages.transform.
        fileEditedRuns.push(`      try {
        const nudge = runEvent(${JSON.stringify(h.skill)}, ${JSON.stringify(canonicalEvent)}, ${h.timeout}, JSON.stringify(event))
        if (nudge) _pendingNudge = nudge
        // Any emitted edit may change boot output (new drafts) — drop the
        // session_start cache so the next messages.transform re-runs and
        // replaces the exact previously injected text.
        _invalidateSessionStartCache()
      } catch (e) {
        console.error("adlc file.edited hook failed:", (e as Error).message)
      }`);
      } else if (nativeEvent === "session.deleted") {
        // session_end has no context-injection target — the session is over.
        // Fire-and-forget dispatcher side-effect through the generic event
        // handler (scripts only; e.g. the team-levelup Phase 0 setup that
        // resolves paths/NEXT_CDR). Output has nowhere to inject, so discard.
        sessionDeletedRuns.push(`      try {
        runEvent(${JSON.stringify(h.skill)}, ${JSON.stringify(canonicalEvent)}, ${h.timeout}, JSON.stringify(event))
      } catch (e) {
        console.error("adlc session.deleted hook failed:", (e as Error).message)
      }`);
      } else if (nativeEvent === "tool.execute.before") {
        // Enforce mode (Layer 5): a deny verdict must BLOCK the tool call —
        // opencode execute.before denies by throwing. Log-only stays
        // fail-open: verdict is surfaced on stderr, never thrown.
        //
        // The guard exits 1 on deny with its verdict line on stdout, so the
        // verdict is recovered from the failed runEvent error's captured
        // stdout (_guardOut) — never from the thrown message alone. A
        // non-zero exit without a deny verdict is treated as an infra failure.
        const isEnforce = h.mode === "enforce";
        entries.push(`    "${nativeEvent}": async (_input, output) => {
      let _out = ""
      let _failed = false
      try {
        _out = runEvent(${JSON.stringify(h.skill)}, ${JSON.stringify(canonicalEvent)}, ${h.timeout}, _callJson(_input))
      } catch (e) {
        _failed = true
        _out = _guardOut(undefined, e)
        if (!_out) console.error(${JSON.stringify(`adlc ${nativeEvent} hook failed:`)}, (e as Error).message)
      }
      const _verdict = _guardAct(_out, ${isEnforce}, ${JSON.stringify(nativeEvent)}, _failed)
      if (_verdict.valid && !_verdict.deny && _out && output.system) output.system.push(_out)
    }`);
      } else {
        // Post-tool and other non-guard hooks (e.g. tool.execute.after) run
        // without _guardAct: they have no verdict contract and cannot block
        // an already-executed tool call (mirrors buildOpenCodeV2Setup).
        entries.push(`    "${nativeEvent}": async (_input, output) => {
      try {
        const ctx = runEvent(${JSON.stringify(h.skill)}, ${JSON.stringify(canonicalEvent)}, ${h.timeout}, _callJson(_input))
        if (ctx && output.system) output.system.push(ctx)
      } catch (e) {
        console.error(${JSON.stringify(`adlc ${nativeEvent} hook failed:`)}, (e as Error).message)
      }
    }`);
      }
    }
  }

  // Non-hook events (session.deleted AND file.edited share the `event`
  // handler namespace) — ONE entry: duplicate object keys would let the
  // second overwrite the first at runtime. Both blocks type-guard on their
  // own native type inside the single handler.
  if (sessionDeletedRuns.length > 0 || fileEditedRuns.length > 0) {
    const eventBlocks = [];
    if (sessionDeletedRuns.length > 0) {
      eventBlocks.push(`      if (event.type === "session.deleted") {
${sessionDeletedRuns.join("\n")}
      }`);
    }
    if (fileEditedRuns.length > 0) {
      eventBlocks.push(`      if (event.type === "file.edited") {
${fileEditedRuns.join("\n")}
      }`);
    }
    entries.push(`    "event": async ({ event }) => {
${eventBlocks.join("\n")}
    }`);
  }

  if (fileEditedRuns.length > 0 && !hasTransform) {
    // No session_start handler declared — without a messages.transform
    // entry nothing would ever drain the nudge. Emit a standalone drainer.
    entries.push(`    "experimental.chat.messages.transform": async (_input, output) => {
      try {
        _drainPendingNudge(output)
      } catch (e) {
        console.error("adlc messages.transform hook failed:", (e as Error).message)
      }
    }`);
  }

  return entries.join(",\n");
}

// ── Claude Code / Cursor: nested JSON merge ─────────────────────────────

function generateJsonNested(agentKey, projectRoot, resolvedEvents, skillsDir, agentConfig) {
  const configPath = join(projectRoot, agentConfig.config_file);
  validateSafeDestination(configPath, projectRoot);
  mkdirSync(dirname(configPath), { recursive: true });

  // Build our hook entries (with marker for idempotent merge).
  const newEntries = buildJsonNestedHooks(resolvedEvents, skillsDir, agentConfig, agentKey);

  let existing = {};
  if (existsSync(configPath)) {
    try {
      const raw = readFileSync(configPath, "utf-8");
      existing = parseJsonPreserving(raw);
    } catch {
      // JSONC preservation (#22): abort on parse failure, don't reset to {}.
      return { path: agentConfig.config_file, merged: false, error: "parse-failed-preserved" };
    }
  }

  // Idempotent merge: strip all marker entries, then add fresh ones.
  const merged = mergeJsonNested(existing, newEntries, agentConfig);
  writeFileSync(configPath, JSON.stringify(merged, null, 2) + "\n", "utf-8");
  return { path: agentConfig.config_file, merged: true };
}

function buildJsonNestedHooks(resolvedEvents, skillsDir, agentConfig, agentKey) {
  // Returns { <NativeEvent>: [ { type, command, timeout?, _adlc_skills_cli: true } ] }
  // or, with agentConfig.matcher_groups, [ { _adlc_skills_cli: true, matcher?, hooks: [ {type, command, timeout?} ] } ]
  const result = {};
  for (const [canonicalEvent, handlers] of Object.entries(resolvedEvents)) {
    const nativeEvent = agentConfig.canonical_to_native[canonicalEvent];
    const entries = [];
    for (const h of handlers) {
      const cmd = buildDispatcherCommand(canonicalEvent, h, skillsDir, agentKey);
      const entry = {
        type: "command",
        command: cmd,
        [HOOK_MARKER]: true,
      };
      // Include timeout in the agent's native unit (ms for gemini/qwen/tabnine).
      entry.timeout = nativeTimeout(agentConfig, h.timeout || 60);
      if (agentConfig.matcher_groups) {
        // Wrap in a matcher group; the marker moves to the group so merge and
        // teardown (which filter top-level entries by marker) still find it.
        delete entry[HOOK_MARKER];
        const group = { [HOOK_MARKER]: true };
        if (h.matcher) group.matcher = h.matcher;
        group.hooks = [entry];
        entries.push(group);
        continue;
      }
      if (h.matcher) entry.matcher = h.matcher;
      entries.push(entry);
    }
    if (entries.length > 0) {
      // Two canonical events can share one native event (file_edited and
      // post_tool_use both → PostToolUse) — accumulate, don't overwrite.
      if (!result[nativeEvent]) result[nativeEvent] = [];
      result[nativeEvent].push(...entries);
    }
  }
  return result;
}

function buildDispatcherCommand(event, handler, skillsDir, agentKey) {
  const timeout = handler.timeout || 60;
  // Context-injection envelope (registry.mjs): appended as a 5th arg so the
  // dispatcher wraps stdout in the JSON shape this agent's hook protocol
  // requires. Plain-passthrough agents (Claude/Codex) get no extra arg.
  const agentConfig = HOOK_AGENTS[agentKey];
  const envelope = agentConfig ? resolveEnvelope(agentConfig, event) : undefined;
  const envelopeArg = envelope ? " " + envelope : "";
  // Claude Code: use ${CLAUDE_PROJECT_DIR}/ for portability (shell-expanded).
  if (agentKey === "claude-code") {
    // Use string concatenation to avoid template-literal interpolation of
    // CLAUDE_PROJECT_DIR (it must be literal in the generated command string).
    const projDir = "${CLAUDE_PROJECT_DIR}";
    return 'node "' + projDir + "/" + DISPATCHER_REL + '" ' + event + " " + handler.skill + " " + skillsDir + " " + timeout + envelopeArg;
  }
  // Codex: use absolute path relative to project root via $(pwd).
  if (agentKey === "codex") {
    return `node ${DISPATCHER_REL} ${event} ${handler.skill} ${skillsDir} ${timeout}${envelopeArg}`;
  }
  // Cursor / generic: relative path.
  return `node ${DISPATCHER_REL} ${event} ${handler.skill} ${skillsDir} ${timeout}${envelopeArg}`;
}

// Convert timeout to the agent's native unit (seconds or milliseconds).
function nativeTimeout(agentConfig, timeoutSeconds) {
  const unit = agentConfig.timeout_unit || "s";
  if (unit === "ms") return timeoutSeconds * 1000;
  return timeoutSeconds;
}

function mergeJsonNested(existing, newEntries, agentConfig) {
  const result = { ...existing };
  const mergeKey = agentConfig.merge_key || "hooks";
  if (!result[mergeKey]) result[mergeKey] = {};

  for (const [nativeEvent, entries] of Object.entries(newEntries)) {
    let existingList = result[mergeKey][nativeEvent] || [];
    // Strip prior marker entries (idempotent — no duplicates on re-install).
    existingList = existingList.filter((e) => !e || !e[HOOK_MARKER]);
    existingList.push(...entries);
    if (existingList.length > 0) {
      result[mergeKey][nativeEvent] = existingList;
    } else {
      delete result[mergeKey][nativeEvent];
    }
  }

  // Clean up empty hook objects.
  if (result[mergeKey] && Object.keys(result[mergeKey]).length === 0) {
    delete result[mergeKey];
  }
  return result;
}

// ── Copilot: dedicated JSON file ────────────────────────────────────────

function generateCopilotJson(projectRoot, resolvedEvents, skillsDir, agentConfig) {
  const configPath = join(projectRoot, agentConfig.config_file);
  validateSafeDestination(configPath, projectRoot);
  mkdirSync(dirname(configPath), { recursive: true });

  const copilotHooks = buildCopilotHooks(resolvedEvents, skillsDir, agentConfig);

  let existing = {};
  if (existsSync(configPath)) {
    try {
      existing = parseJsonPreserving(readFileSync(configPath, "utf-8"));
    } catch {
      return { path: agentConfig.config_file, merged: false, error: "parse-failed-preserved" };
    }
  }

  // Merge: strip marker entries, add fresh.
  const merged = mergeCopilotJson(existing, copilotHooks);
  writeFileSync(configPath, JSON.stringify(merged, null, 2) + "\n", "utf-8");
  return { path: agentConfig.config_file, merged: true };
}

function buildCopilotHooks(resolvedEvents, skillsDir, agentConfig) {
  const result = {};
  for (const [canonicalEvent, handlers] of Object.entries(resolvedEvents)) {
    const nativeEvent = agentConfig.canonical_to_native[canonicalEvent];
    const entries = [];
    for (const h of handlers) {
      const bashCmd = buildDispatcherCommand(canonicalEvent, h, skillsDir, "github-copilot");
      const envelope = resolveEnvelope(agentConfig, canonicalEvent);
      const envelopeArg = envelope ? " " + envelope : "";
      const psCmd = `node ${DISPATCHER_REL.replace(/\//g, "\\")} ${canonicalEvent} ${h.skill} ${skillsDir.replace(/\//g, "\\")} ${h.timeout || 60}${envelopeArg}`;
      entries.push({
        type: "command",
        bash: bashCmd,
        powershell: psCmd,
        timeoutSec: h.timeout || 60,
        [HOOK_MARKER]: true,
      });
    }
    if (entries.length > 0) {
      // Two canonical events can share one native event (file_edited and
      // post_tool_use both → PostToolUse) — accumulate, don't overwrite.
      if (!result[nativeEvent]) result[nativeEvent] = [];
      result[nativeEvent].push(...entries);
    }
  }
  return result;
}

function mergeCopilotJson(existing, newHooks) {
  const result = { ...existing };
  for (const [nativeEvent, entries] of Object.entries(newHooks)) {
    let existingList = result[nativeEvent] || [];
    existingList = existingList.filter((e) => !e || !e[HOOK_MARKER]);
    existingList.push(...entries);
    if (existingList.length > 0) {
      result[nativeEvent] = existingList;
    } else {
      delete result[nativeEvent];
    }
  }
  return result;
}

// ── Codex: TOML format (.codex/config.toml) ─────────────────────────────

function generateToml(projectRoot, resolvedEvents, skillsDir, agentConfig, agentKey) {
  const configPath = join(projectRoot, agentConfig.config_file);
  validateSafeDestination(configPath, projectRoot);
  mkdirSync(dirname(configPath), { recursive: true });

  // Build TOML fragment for our hooks.
  const tomlFragment = buildTomlFragment(resolvedEvents, skillsDir, agentConfig, agentKey);

  let existingContent = "";
  if (existsSync(configPath)) {
    try {
      existingContent = readFileSync(configPath, "utf-8");
    } catch {
      // Unreadable config (EACCES, EISDIR): preserve, never overwrite (spec-kit #3861).
      return { path: agentConfig.config_file, merged: false, error: "read-failed-preserved" };
    }
  }

  // Idempotent: strip prior marker blocks, then append fresh.
  const cleaned = stripTomlMarkerBlocks(existingContent);
  const newContent = cleaned + (cleaned && !cleaned.endsWith("\n") ? "\n\n" : cleaned ? "\n" : "") + tomlFragment;
  writeFileSync(configPath, newContent, "utf-8");
  return { path: agentConfig.config_file, merged: true };
}

function buildTomlFragment(resolvedEvents, skillsDir, agentConfig, agentKey) {
  const lines = [`# ${MARKER} — do not edit`];
  for (const [canonicalEvent, handlers] of Object.entries(resolvedEvents)) {
    const nativeEvent = agentConfig.canonical_to_native[canonicalEvent];
    for (const h of handlers) {
      const cmd = buildDispatcherCommand(canonicalEvent, h, skillsDir, agentKey);
      const timeout = nativeTimeout(agentConfig, h.timeout || 60);
      const matcher = h.matcher || "*";
      lines.push("");
      lines.push(`[[hooks.${nativeEvent}]]`);
      lines.push(`matcher = ${tomlQuote(matcher)}`);
      lines.push("");
      lines.push(`[[hooks.${nativeEvent}.hooks]]`);
      lines.push(`type = "command"`);
      lines.push(`command = ${tomlQuote(cmd)}`);
      lines.push(`timeout = ${timeout}`);
      lines.push(`adlc_skills_marker = true`);
    }
  }
  return lines.join("\n") + "\n";
}

function tomlQuote(value) {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function stripTomlMarkerBlocks(content) {
  // Remove [[hooks.*]] top-level blocks (and their [[hooks.*.hooks]] sub-blocks)
  // that contain adlc_skills_marker = true.
  const lines = content.split("\n");
  const result = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    // Match top-level hooks blocks: [[hooks.<Event>]] (no .hooks suffix)
    const isTopLevelHook = /^\[\[hooks\.\w+\]\]$/.test(line.trim());

    if (isTopLevelHook) {
      // Collect this block (top-level + sub-blocks) until the next top-level
      // [[hooks.<Event>]] or a non-[[ line.
      const blockLines = [line];
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j].trim();
        if (/^\[\[hooks\.\w+\]\]$/.test(nextLine)) break; // next top-level
        blockLines.push(lines[j]);
        j++;
      }

      // Check if this block has our marker (adlc_skills_marker = true on a hook entry).
      // Do NOT check for the comment MARKER — it's a file-level header that
      // can appear between blocks and would cause false positives.
      const hasMarker = blockLines.some((l) => l.includes("adlc_skills_marker = true"));

      if (hasMarker) {
        i = j; // skip the entire block
        continue;
      }
    }

    result.push(line);
    i++;
  }

  // Clean up excessive blank lines.
  return result.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").trimEnd() + "\n";
}

// ── Devin: root-nested JSON (.devin/hooks.v1.json) ──────────────────────

function generateJsonRootNested(projectRoot, resolvedEvents, skillsDir, agentConfig, agentKey) {
  const configPath = join(projectRoot, agentConfig.config_file);
  validateSafeDestination(configPath, projectRoot);
  mkdirSync(dirname(configPath), { recursive: true });

  // Build root-level entries: { <NativeEvent>: [ {type, command, timeout, _adlc_skills_cli: true} ] }
  const newEntries = buildJsonNestedHooks(resolvedEvents, skillsDir, agentConfig, agentKey);

  let existing = {};
  if (existsSync(configPath)) {
    try {
      existing = parseJsonPreserving(readFileSync(configPath, "utf-8"));
    } catch {
      return { path: agentConfig.config_file, merged: false, error: "parse-failed-preserved" };
    }
  }

  // Merge at root level (no "hooks" wrapper).
  const merged = mergeJsonRootNested(existing, newEntries);
  writeFileSync(configPath, JSON.stringify(merged, null, 2) + "\n", "utf-8");
  return { path: agentConfig.config_file, merged: true };
}

function mergeJsonRootNested(existing, newEntries) {
  const result = { ...existing };
  for (const [nativeEvent, entries] of Object.entries(newEntries)) {
    let existingList = result[nativeEvent] || [];
    existingList = existingList.filter((e) => !e || !e[HOOK_MARKER]);
    existingList.push(...entries);
    if (existingList.length > 0) {
      result[nativeEvent] = existingList;
    } else {
      delete result[nativeEvent];
    }
  }
  return result;
}

// ── Antigravity: named-hook protojson (.agents/hooks.json) ──────────────

const ANTIGRAVITY_FLAT_EVENTS = new Set(["SessionStart", "PreInvocation", "PostInvocation", "Stop"]);
const ANTIGRAVITY_TOOL_MAP = {
  write: "write_file",
  edit: "edit_file",
  bash: "run_command",
};

const ANTIGRAVITY_SAFE_TOKEN = /^[A-Za-z0-9_./:-]+$/;
const ANTIGRAVITY_SAFE_PATH = /^[A-Za-z0-9_./: -]+$/;
const ANTIGRAVITY_UNSAFE_CHARS = /[\x00-\x1f\x7f%!^"'`$\\&|<>;()]/;

function formatAntigravityToken(value, label, allowSpaces = false) {
  const str = String(value);
  if (!str) {
    throw new Error(`Unsafe Antigravity hook ${label}: empty value`);
  }
  if (ANTIGRAVITY_UNSAFE_CHARS.test(str)) {
    throw new Error(`Unsafe Antigravity hook ${label}: ${JSON.stringify(str)}`);
  }
  if (!allowSpaces) {
    if (!ANTIGRAVITY_SAFE_TOKEN.test(str)) {
      throw new Error(`Unsafe Antigravity hook ${label}: ${JSON.stringify(str)}`);
    }
    return str;
  }
  if (!ANTIGRAVITY_SAFE_PATH.test(str)) {
    throw new Error(`Unsafe Antigravity hook ${label}: ${JSON.stringify(str)}`);
  }
  // Safe in both POSIX sh -c and Windows cmd /c once metacharacters and
  // control characters are rejected above.
  return str.includes(" ") ? `"${str}"` : str;
}

function mapAntigravityMatcher(matcher, canonicalEvent) {
  if (!matcher) {
    return canonicalEvent === "file_edited" ? "write_file|edit_file" : "*";
  }
  return matcher
    .split("|")
    .map((token) => {
      const lower = token.toLowerCase();
      return Object.hasOwn(ANTIGRAVITY_TOOL_MAP, lower) ? ANTIGRAVITY_TOOL_MAP[lower] : token;
    })
    .join("|");
}

export function buildAntigravityCommand(canonicalEvent, handler, skillsDir, agentConfig) {
  const timeout = handler.timeout || 60;
  const effectiveSkillsDir = skillsDir || ".agents/skills";
  const envelope = resolveEnvelope(agentConfig, canonicalEvent);
  // Antigravity runs hook commands with CWD set to the directory containing
  // hooks.json (.agents/) via sh -c (Unix) or cmd /c (Windows). Validate every
  // token against a cross-platform allowlist so zero injection is possible.
  const tokens = [
    formatAntigravityToken("dispatcher.mjs", "script"),
    formatAntigravityToken(canonicalEvent, "event"),
    formatAntigravityToken(handler.skill, "skill"),
    formatAntigravityToken(effectiveSkillsDir, "skillsDir", true),
    formatAntigravityToken(timeout, "timeout"),
  ];
  if (envelope) tokens.push(formatAntigravityToken(envelope, "envelope"));
  if (canonicalEvent === "pre_tool_use") {
    tokens.push(formatAntigravityToken(handler.mode === "enforce" ? "enforce" : "log-only", "mode"));
  }
  return "node " + tokens.join(" ");
}

function buildAntigravityHookSpec(resolvedEvents, skillsDir, agentConfig) {
  const spec = {};
  for (const [canonicalEvent, handlers] of Object.entries(resolvedEvents)) {
    const nativeEvent = agentConfig.canonical_to_native[canonicalEvent];
    if (!nativeEvent) continue;
    for (const h of handlers) {
      const timeoutSec = h.timeout || 60;
      const entry = {
        type: "command",
        command: buildAntigravityCommand(canonicalEvent, h, skillsDir, agentConfig),
        // +5s buffer lets dispatcher.mjs handle child timeout and emit an
        // unattended deny verdict before Antigravity kills the hook process.
        timeout: nativeTimeout(agentConfig, timeoutSec + 5),
      };
      if (!spec[nativeEvent]) spec[nativeEvent] = [];
      if (ANTIGRAVITY_FLAT_EVENTS.has(nativeEvent)) {
        spec[nativeEvent].push(entry);
      } else {
        spec[nativeEvent].push({
          matcher: mapAntigravityMatcher(h.matcher, canonicalEvent),
          hooks: [entry],
        });
      }
    }
  }
  return spec;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function generateAntigravityJson(projectRoot, resolvedEvents, skillsDir, agentConfig, agentKey) {
  const configPath = join(projectRoot, agentConfig.config_file);
  validateSafeDestination(configPath, projectRoot);
  mkdirSync(dirname(configPath), { recursive: true });

  const hookName = agentConfig.hook_name || "adlc-skills";
  const hookSpec = buildAntigravityHookSpec(resolvedEvents, skillsDir, agentConfig);
  if (Object.keys(hookSpec).length === 0) {
    return removeAntigravityHooks(agentKey, projectRoot);
  }

  let existing = {};
  if (existsSync(configPath)) {
    try {
      const parsed = parseJsonPreserving(readFileSync(configPath, "utf-8"));
      if (!isPlainObject(parsed)) {
        return { path: agentConfig.config_file, merged: false, error: "parse-failed-preserved" };
      }
      existing = parsed;
    } catch {
      return { path: agentConfig.config_file, merged: false, error: "parse-failed-preserved" };
    }
  }

  // Namespace all managed entries under the stable hook name so unrelated
  // sibling hooks are preserved and no non-schema marker keys leak into protojson.
  const merged = { ...existing, [hookName]: hookSpec };
  writeFileSync(configPath, JSON.stringify(merged, null, 2) + "\n", "utf-8");
  return { path: agentConfig.config_file, merged: true };
}

function removeAntigravityHooks(agentKey, projectRoot) {
  const agentConfig = HOOK_AGENTS[agentKey];
  const configPath = join(projectRoot, agentConfig.config_file);
  if (!existsSync(configPath)) return null;

  validateSafeDestination(configPath, projectRoot);

  const hookName = agentConfig.hook_name || "adlc-skills";
  try {
    const data = parseJsonPreserving(readFileSync(configPath, "utf-8"));
    if (!isPlainObject(data)) {
      return { path: agentConfig.config_file, action: "manual" };
    }
    if (!Object.hasOwn(data, hookName)) {
      return { path: agentConfig.config_file, action: "no-hooks" };
    }
    delete data[hookName];
    if (Object.keys(data).length === 0) {
      rmSync(configPath);
      return { path: agentConfig.config_file, action: "deleted" };
    }
    writeFileSync(configPath, JSON.stringify(data, null, 2) + "\n", "utf-8");
    return { path: agentConfig.config_file, action: "cleaned" };
  } catch {
    return { path: agentConfig.config_file, action: "manual" };
  }
}

// ── Teardown (surgical removal) ─────────────────────────────────────────

export function removeHooks(agentKey, projectRoot) {
  const agentConfig = HOOK_AGENTS[agentKey];
  if (!agentConfig) return null;

  const configPath = join(projectRoot, agentConfig.config_file);

  if (agentConfig.format === "ts-plugin") {
    // Dedicated file — delete if it has our marker.
    if (existsSync(configPath)) {
      validateSafeDestination(configPath, projectRoot);
      let content;
      try {
        content = readFileSync(configPath, "utf-8");
      } catch {
        // Unreadable plugin file: leave it alone (spec-kit #3861).
        return { path: agentConfig.config_file, action: "manual" };
      }
      if (hasOurMarker(content)) {
        rmSync(configPath);
        return { path: agentConfig.config_file, action: "deleted" };
      }
    }
    // Upgrade residue: the pre-rename opencode filename may still exist
    // alongside (or instead of) the canonical one — same marker gate.
    if (agentKey === "opencode" && removeLegacyOpenCodePlugin(projectRoot)) {
      return { path: LEGACY_OPENCODE_PLUGIN, action: "deleted" };
    }
    return null;
  }

  if (agentConfig.format === "copilot-json") {
    if (existsSync(configPath)) {
      validateSafeDestination(configPath, projectRoot);
      try {
        const data = parseJsonPreserving(readFileSync(configPath, "utf-8"));
        const cleaned = stripMarkerEntries(data);
        if (Object.keys(cleaned).length === 0) {
          return { path: agentConfig.config_file, action: "deleted" };
        }
        writeFileSync(configPath, JSON.stringify(cleaned, null, 2) + "\n", "utf-8");
        return { path: agentConfig.config_file, action: "cleaned" };
      } catch {
        return { path: agentConfig.config_file, action: "manual" };
      }
    }
    return null;
  }

  if (agentConfig.format === "json-nested") {
    return removeNativeEventHooks(agentKey, projectRoot);
  }

  if (agentConfig.format === "json-root-nested") {
    return removeRootNestedEvents(agentKey, projectRoot);
  }

  if (agentConfig.format === "toml") {
    return removeTomlEvents(agentKey, projectRoot);
  }

  if (agentConfig.format === "antigravity-json") {
    return removeAntigravityHooks(agentKey, projectRoot);
  }

  return null;
}

function removeNativeEventHooks(agentKey, projectRoot) {
  const agentConfig = HOOK_AGENTS[agentKey];
  const configPath = join(projectRoot, agentConfig.config_file);
  if (!existsSync(configPath)) return null;

  // Safe-destination validation on teardown too (spec-kit R3): a symlinked
  // config must not redirect rewrites outside the project.
  validateSafeDestination(configPath, projectRoot);

  try {
    const data = parseJsonPreserving(readFileSync(configPath, "utf-8"));
    const mergeKey = agentConfig.merge_key || "hooks";
    if (!data[mergeKey]) return { path: agentConfig.config_file, action: "no-hooks" };

    let removedAny = false;
    for (const event of Object.keys(data[mergeKey])) {
      const before = data[mergeKey][event].length;
      data[mergeKey][event] = data[mergeKey][event].filter((e) => !e || !e[HOOK_MARKER]);
      if (data[mergeKey][event].length < before) removedAny = true;
      if (data[mergeKey][event].length === 0) delete data[mergeKey][event];
    }
    if (Object.keys(data[mergeKey]).length === 0) delete data[mergeKey];

    if (removedAny) {
      writeFileSync(configPath, JSON.stringify(data, null, 2) + "\n", "utf-8");
      return { path: agentConfig.config_file, action: "cleaned" };
    }
    return { path: agentConfig.config_file, action: "no-hooks" };
  } catch {
    return { path: agentConfig.config_file, action: "manual" };
  }
}

function stripMarkerEntries(data) {
  const result = { ...data };
  for (const key of Object.keys(result)) {
    if (Array.isArray(result[key])) {
      result[key] = result[key].filter((e) => !e || !e[HOOK_MARKER]);
      if (result[key].length === 0) delete result[key];
    }
  }
  return result;
}

function removeRootNestedEvents(agentKey, projectRoot) {
  const agentConfig = HOOK_AGENTS[agentKey];
  const configPath = join(projectRoot, agentConfig.config_file);
  if (!existsSync(configPath)) return null;

  validateSafeDestination(configPath, projectRoot);

  try {
    const data = parseJsonPreserving(readFileSync(configPath, "utf-8"));
    let removedAny = false;
    for (const event of Object.keys(data)) {
      if (!Array.isArray(data[event])) continue;
      const before = data[event].length;
      data[event] = data[event].filter((e) => !e || !e[HOOK_MARKER]);
      if (data[event].length < before) removedAny = true;
      if (data[event].length === 0) delete data[event];
    }

    if (removedAny) {
      if (Object.keys(data).length === 0) {
        rmSync(configPath);
        return { path: agentConfig.config_file, action: "deleted" };
      }
      writeFileSync(configPath, JSON.stringify(data, null, 2) + "\n", "utf-8");
      return { path: agentConfig.config_file, action: "cleaned" };
    }
    return { path: agentConfig.config_file, action: "no-hooks" };
  } catch {
    return { path: agentConfig.config_file, action: "manual" };
  }
}

function removeTomlEvents(agentKey, projectRoot) {
  const agentConfig = HOOK_AGENTS[agentKey];
  const configPath = join(projectRoot, agentConfig.config_file);
  if (!existsSync(configPath)) return null;

  validateSafeDestination(configPath, projectRoot);

  let content;
  try {
    content = readFileSync(configPath, "utf-8");
  } catch {
    // Unreadable config: leave it alone, ask for manual removal (spec-kit #3861).
    return { path: agentConfig.config_file, action: "manual" };
  }
  if (!content.includes("adlc_skills_marker") && !hasOurMarker(content)) {
    return { path: agentConfig.config_file, action: "no-hooks" };
  }

  const cleaned = stripTomlMarkerBlocks(content);
  // If only our marker comment remains, delete the file.
  const trimmed = cleaned.trim();
  if (!trimmed || trimmed === `# ${MARKER} — do not edit` || trimmed === `# ${LEGACY_MARKER} — do not edit`) {
    rmSync(configPath);
    return { path: agentConfig.config_file, action: "deleted" };
  }
  writeFileSync(configPath, cleaned, "utf-8");
  return { path: agentConfig.config_file, action: "cleaned" };
}

// ── Safety: JSONC preservation ──────────────────────────────────────────

function parseJsonPreserving(raw) {
  // Strip JSONC comments (// and /* */) before parsing.
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
  return JSON.parse(stripped);
}

// ── Safety: safe-destination validation (spec-kit #12) ──────────────────

function validateSafeDestination(targetPath, projectRoot) {
  // Canonicalize the root once (resolves symlinks, e.g. macOS /var → /private/var).
  let realRoot;
  try {
    realRoot = realpathSync(projectRoot);
  } catch {
    return; // can't validate, proceed
  }

  // Build the canonical target relative to the real root. This keeps both
  // sides on the same realpath basis so symlinked temp dirs (macOS /var)
  // don't produce false "outside project root" positives.
  const relTarget = relative(projectRoot, targetPath);
  let canonicalTarget = relTarget.startsWith("..")
    ? resolve(targetPath) // already escaping — keep absolute
    : resolve(realRoot, relTarget);

  // Walk existing ancestors of the target, realpath-ing each, to catch
  // genuine symlink redirects that point outside the project root (spec-kit #12).
  // We stop at the first existing ancestor so new-file paths validate against
  // their real parent rather than the (non-existent) target itself.
  let check = canonicalTarget;
  let realAncestor = null;
  while (check && check !== dirname(check)) {
    if (existsSync(check)) {
      try {
        realAncestor = realpathSync(check);
      } catch {
        realAncestor = check;
      }
      break;
    }
    check = dirname(check);
  }

  const base = realAncestor || canonicalTarget;
  const rel = relative(realRoot, base);

  // If the resolved ancestor escapes the project root, reject.
  if (rel.startsWith("..") || (isAbsolute(rel) && !base.startsWith(realRoot))) {
    throw new Error(`Unsafe destination: ${targetPath} resolves outside project root (possible symlink redirect)`);
  }
}

/** @deprecated Use resolveHooks. */
export function resolveEvents(manifest, agentConfig) {
  return resolveHooks(manifest, agentConfig);
}

/** @deprecated Use installHooks. */
export function installEvents(agentKey, projectRoot, resolvedEvents, agentSkillsDir) {
  return installHooks(agentKey, projectRoot, resolvedEvents, agentSkillsDir);
}

/** @deprecated Use removeHooks. */
export function removeEvents(agentKey, projectRoot) {
  return removeHooks(agentKey, projectRoot);
}

// Agent registry — data-driven table of all supported coding agents.
// Each entry declares where npx skills installs SKILL.md files (skills_dir),
// where we generate command files (commands_dir), the file format, and whether
// the agent supports session_start context-injection events.
//
// ── user_invoked_mode ──────────────────────────────────────────────────
// For user-invoked skills (disable-model-invocation: true) on wrapper-default
// agents, `user_invoked_mode` picks the command body strategy:
//   "wrapper"   — thin "Invoke the X skill." command (opencode). The skill is
//                 in <available_skills> (opencode ignores the flag), so the
//                 model calls skill({name}) and the skill loads via the tool.
//   "execution" — inline the full body as imperative steps (default). Used
//                 when the agent respects disable-model-invocation (claude-code
//                 hides such skills from the model, so a skill-tool call fails).

export const AGENTS = {
  // ── Markdown command agents ──────────────────────────────────────────
  opencode: {
    name: "OpenCode",
    npx_agent: "opencode",
    skills_dir: ".agents/skills",
    global_skills_dir: "~/.config/opencode/skills",
    commands_dir: ".opencode/commands",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "wrapper",
    events: true,
    user_invoked_mode: "wrapper",
  },
  "claude-code": {
    name: "Claude Code",
    npx_agent: "claude-code",
    skills_dir: ".claude/skills",
    global_skills_dir: "~/.claude/skills",
    commands_dir: ".claude/commands",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "wrapper",
    events: true,
  },
  cursor: {
    name: "Cursor",
    npx_agent: "cursor",
    skills_dir: ".agents/skills",
    global_skills_dir: "~/.cursor/skills",
    commands_dir: ".cursor/commands",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "wrapper",
    events: true,
  },
  "github-copilot": {
    name: "GitHub Copilot",
    npx_agent: "github-copilot",
    skills_dir: ".agents/skills",
    global_skills_dir: "~/.copilot/skills",
    commands_dir: ".github/prompts",
    commands_ext: ".prompt.md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "wrapper",
    events: true,
  },
  codex: {
    name: "Codex",
    npx_agent: "codex",
    skills_dir: ".agents/skills",
    global_skills_dir: "~/.codex/skills",
    commands_dir: "~/.codex/prompts",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "wrapper",
    events: true,
  },
  devin: {
    name: "Devin",
    npx_agent: "devin",
    skills_dir: ".devin/skills",
    global_skills_dir: "~/.config/devin/skills",
    commands_dir: ".devin/commands",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: true,
  },
  amp: {
    name: "Amp",
    npx_agent: "amp",
    skills_dir: ".agents/skills",
    global_skills_dir: "~/.config/agents/skills",
    commands_dir: ".agents/commands",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
  augment: {
    name: "Augment",
    npx_agent: "augment",
    skills_dir: ".augment/skills",
    global_skills_dir: "~/.augment/skills",
    commands_dir: ".augment/commands",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
  bob: {
    name: "IBM Bob",
    npx_agent: "bob",
    skills_dir: ".bob/skills",
    global_skills_dir: "~/.bob/skills",
    commands_dir: ".bob/commands",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
  codebuddy: {
    name: "CodeBuddy",
    npx_agent: "codebuddy",
    skills_dir: ".codebuddy/skills",
    global_skills_dir: "~/.codebuddy/skills",
    commands_dir: ".codebuddy/commands",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
  cline: {
    name: "Cline",
    npx_agent: "cline",
    skills_dir: ".agents/skills",
    global_skills_dir: "~/.agents/skills",
    commands_dir: ".clinerules/workflows",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
  firebender: {
    name: "Firebender",
    npx_agent: "firebender",
    skills_dir: ".agents/skills",
    global_skills_dir: "~/.firebender/skills",
    commands_dir: ".firebender/commands",
    commands_ext: ".mdc",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
  forge: {
    name: "ForgeCode",
    npx_agent: null,
    skills_dir: ".agents/skills",
    global_skills_dir: null,
    commands_dir: ".forge/commands",
    commands_ext: ".md",
    args_placeholder: "{{parameters}}",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
  junie: {
    name: "Junie",
    npx_agent: "junie",
    skills_dir: ".junie/skills",
    global_skills_dir: "~/.junie/skills",
    commands_dir: ".junie/commands",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
  kilo: {
    name: "Kilo Code",
    npx_agent: "kilo",
    skills_dir: ".kilocode/skills",
    global_skills_dir: "~/.kilocode/skills",
    commands_dir: ".kilocode/workflows",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
  "kiro-cli": {
    name: "Kiro CLI",
    npx_agent: "kiro-cli",
    skills_dir: ".kiro/skills",
    global_skills_dir: "~/.kiro/skills",
    commands_dir: ".kiro/prompts",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
  omp: {
    name: "OMP",
    npx_agent: null,
    skills_dir: ".agents/skills",
    global_skills_dir: null,
    commands_dir: ".omp/commands",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
  pi: {
    name: "Pi",
    npx_agent: "pi",
    skills_dir: ".pi/skills",
    global_skills_dir: "~/.pi/agent/skills",
    commands_dir: ".pi/prompts",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
  qoder: {
    name: "Qoder",
    npx_agent: "qoder",
    skills_dir: ".qoder/skills",
    global_skills_dir: "~/.qoder/skills",
    commands_dir: ".qoder/commands",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
  "qwen-code": {
    name: "Qwen Code",
    npx_agent: "qwen-code",
    skills_dir: ".qwen/skills",
    global_skills_dir: "~/.qwen/skills",
    commands_dir: ".qwen/commands",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: true,
  },
  shai: {
    name: "Shai",
    npx_agent: null,
    skills_dir: ".agents/skills",
    global_skills_dir: null,
    commands_dir: ".shai/commands",
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
  // ── TOML command agents ──────────────────────────────────────────────
  "gemini-cli": {
    name: "Gemini CLI",
    npx_agent: "gemini-cli",
    skills_dir: ".agents/skills",
    global_skills_dir: "~/.gemini/skills",
    commands_dir: ".gemini/commands",
    commands_ext: ".toml",
    args_placeholder: "{{args}}",
    format: "toml",
    default_mode: "inline",
    events: true,
  },
  "tabnine-cli": {
    name: "Tabnine CLI",
    npx_agent: "tabnine-cli",
    skills_dir: ".tabnine/agent/skills",
    global_skills_dir: "~/.tabnine/agent/skills",
    commands_dir: ".tabnine/agent/commands",
    commands_ext: ".toml",
    args_placeholder: "{{args}}",
    format: "toml",
    default_mode: "inline",
    events: true,
  },
  antigravity: {
    name: "Antigravity",
    npx_agent: null,
    skills_dir: ".agents/skills",
    global_skills_dir: "~/.gemini/config/skills",
    // Antigravity loads skills and hooks.json directly (no slash-command dir).
    commands_dir: null,
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: true,
  },
  // ── YAML command agents ──────────────────────────────────────────────
  goose: {
    name: "Goose",
    npx_agent: "goose",
    skills_dir: ".goose/skills",
    global_skills_dir: "~/.config/goose/skills",
    commands_dir: ".goose/recipes",
    commands_ext: ".yaml",
    args_placeholder: "{{args}}",
    format: "yaml",
    default_mode: "inline",
    events: false,
  },
  // ── Generic fallback ─────────────────────────────────────────────────
  generic: {
    name: "Generic (custom commands dir)",
    npx_agent: "universal",
    skills_dir: ".agents/skills",
    global_skills_dir: "~/.config/agents/skills",
    commands_dir: null,
    commands_ext: ".md",
    args_placeholder: "$ARGUMENTS",
    format: "markdown",
    default_mode: "inline",
    events: false,
  },
};

export const GENERATED_HEADER = "<!-- generated by adlc-cli";
export const GENERATED_TEXT = "generated by adlc-cli";
export const SOURCE_MARKER = "source:";

// Gemini has two names: `gemini-cli` in this registry (skill installs, hooks)
// and `gemini` in RUN_PROFILES (`agent run`). `workspace setup -a <agent>`
// uses one value for both, so each side accepts the other's name.
const INSTALL_ALIASES = { gemini: "gemini-cli" };
const RUN_ALIASES = { "gemini-cli": "gemini" };

/** The agent-registry key for `key` (`gemini` -> `gemini-cli`). */
export function installAgentKey(key) {
  return Object.hasOwn(INSTALL_ALIASES, key) ? INSTALL_ALIASES[key] : key;
}

/** The run-profile key for `key` (`gemini-cli` -> `gemini`). */
export function runAgentKey(key) {
  return Object.hasOwn(RUN_ALIASES, key) ? RUN_ALIASES[key] : key;
}

export function getAgent(key) {
  return AGENTS[installAgentKey(key)] || null;
}

export function getEventAgents() {
  return Object.entries(AGENTS)
    .filter(([, a]) => a.events)
    .map(([key, a]) => ({ key, ...a }));
}

/** Alias kept for symmetry with the hook renames (same AGENTS.events filter). */
export function getHookAgents() {
  return getEventAgents();
}

export function getCommandAgents() {
  return Object.entries(AGENTS)
    .filter(([key]) => key !== "generic")
    .map(([key, a]) => ({ key, ...a }));
}

export function resolveNpxAgent(agent) {
  const entry = AGENTS[installAgentKey(agent)];
  if (!entry) return null;
  return entry.npx_agent || "universal";
}

// ── Run profiles (headless task execution) ─────────────────────────────
// Per-agent headless invocation data, ported from
// agentic-container/packages/runtime/src/engine/agent-registry.ts:11-52.
// Only agents with a run profile can be used with `adlc-cli run`.
// v1: the 4 agents supported by the Agentic Container.

// Run profiles are per-agent: the same abstract run setting maps to a
// different CLI flag (or no flag at all) on each agent.
//   - `modelFlag`  — `--model`-style flag the model id is passed with.
//   - `modeFlag`   — flag selecting the agent's execution mode (plan vs build
//                    work). opencode picks its agent (`--agent plan`), claude
//                    picks its permission mode (`--permission-mode plan`),
//                    gemini its approval mode (`--approval-mode ...`). A null
//                    modeFlag means the agent has no such switch: requesting a
//                    mode for it fails the run instead of being dropped.
export const RUN_PROFILES = {
  opencode: {
    binary: "opencode",
    args: ["run", "--format", "json"],
    promptPosition: "arg",
    outputFormat: "json",
    permissionMode: "auto",
    modelFlag: "-m",
    modeFlag: "--agent",
    // No sessionFlag: opencode's `run --session <id>` only continues an
    // EXISTING session and exits 1 ("Session not found") for an id it has
    // never seen, so a minted per-step id failed every agent step (2.17.0).
    // The per-step transcript keeps its stdout leg; the session leg stays
    // empty until the id opencode reports is captured instead.
    // Interactive handoff form (TTY): full TUI with the prompt auto-sent, which
    // stays resident so the user can answer follow-up questions. NOT
    // `run -i` — on opencode 1.17+ that flag is a no-op (the handler only
    // reads the hidden `--mini`: "run --interactive exits as soon as the
    // prompt's turn completes", anomalyco/opencode#41513).
    interactive: { args: ["--prompt"] },
  },
  "claude-code": {
    binary: "claude",
    args: ["-p", "--output-format", "stream-json", "--verbose"],
    promptPosition: "arg",
    outputFormat: "stream-json",
    permissionMode: "allowed-tools",
    allowedTools: ["Read", "Edit", "Write", "Bash", "WebFetch"],
    modelFlag: "--model",
    modeFlag: "--permission-mode",
    // claude's interactive REPL takes the initial prompt as a positional arg.
    interactive: { args: [] },
  },
  goose: {
    binary: "goose",
    args: ["run", "--output-format", "stream-json", "-t"],
    promptPosition: "arg",
    outputFormat: "stream-json",
    permissionMode: "auto",
    envVars: { GOOSE_MODE: "auto" },
    modelFlag: null,
    modeFlag: null,
    interactive: null,
  },
  gemini: {
    binary: "gemini",
    args: ["-p"],
    promptPosition: "arg",
    outputFormat: "text",
    permissionMode: "sandbox",
    modelFlag: "-m",
    modeFlag: "--approval-mode",
    interactive: null,
  },
  codex: {
    binary: "codex",
    args: ["exec", "--json"],
    promptPosition: "arg",
    outputFormat: "json",
    permissionMode: "sandbox",
    modelFlag: "--model",
    modeFlag: "--sandbox",
    interactive: null,
  },
};

export function getRunProfile(key) {
  const profile = RUN_PROFILES[runAgentKey(key)];
  if (!profile) {
    throw new Error(
      `Unsupported agent for run: "${key}". Supported: ${Object.keys(RUN_PROFILES).join(", ")}`,
    );
  }
  return profile;
}

// ── Hooks (canonical) / Events (deprecated alias) ────────────────────────
// Canonical hook names (snake_case). The dispatcher and .hooks.json use
// these. Each agent adapter translates them to the agent's native casing.
// `.events.json` / `manifest.events` / EVENT_* names remain as deprecated
// aliases until v3.

export const CANONICAL_HOOKS = [
  "session_start",
  "session_compact",
  "pre_tool_use",
  "post_tool_use",
  "file_edited",
  "session_end",
  "user_prompt_submit",
  "stop",
];

// Deprecated alias: same reference so both names stay in sync.
/** @deprecated Use CANONICAL_HOOKS. */
export const CANONICAL_EVENTS = CANONICAL_HOOKS;

// Hooks where the body-injection path (superpowers model) applies.
// Script path (spec-kit model) applies to ALL hooks.
/** Canonical. */
export const BODY_INJECTION_HOOKS = new Set(["session_start", "session_compact", "user_prompt_submit"]);
/** @deprecated Use BODY_INJECTION_HOOKS. */
export const BODY_INJECTION_EVENTS = BODY_INJECTION_HOOKS;

// Context-injection envelope for hook stdout, per agent + canonical event.
//
// Not every agent injects a hook's plain-text stdout as model context:
//   - Claude Code and Codex DO (plain stdout → context on session_start and
//     user_prompt_submit). No envelope needed.
//   - Gemini/Tabnine/Qwen/Devin are JSON-only protocols: plain stdout becomes
//     user-facing noise (Gemini/Tabnine treat it as `systemMessage`), never
//     context. Injection requires a JSON envelope.
//   - Copilot CLI discards non-JSON stdout; sessionStart accepts a top-level
//     `additionalContext` field. Its userPromptSubmitted output is NOT
//     processed (per-prompt injection impossible).
//   - Cursor parses stdout as JSON; sessionStart accepts a top-level
//     `additional_context` (snake_case) field. Its beforeSubmitPrompt output
//     schema has no context field (per-prompt injection impossible).
//   - opencode hooks are in-process TS functions (no stdout); the generated
//     plugin captures dispatcher output and pushes it into hook outputs.
//
// Envelope tokens (resolved per event, with "*" as the fallback key):
//   "hookSpecificOutput" → {"hookSpecificOutput": {"additionalContext": ...}}
//   "additionalContext"  → {"additionalContext": ...}   (top-level, Copilot)
//   "additional_context" → {"additional_context": ...}  (top-level, Cursor)
//   "suppress"           → emit nothing (strict-JSON agents on events whose
//                          output can't be used — avoids parse errors and
//                          user-facing systemMessage noise)
// Absent (no matching key and no "*") → plain stdout passthrough.
export const CONTEXT_ENVELOPES = {
  hookSpecificOutput: (text) => JSON.stringify({ hookSpecificOutput: { additionalContext: text } }),
  additionalContext: (text) => JSON.stringify({ additionalContext: text }),
  additional_context: (text) => JSON.stringify({ additional_context: text }),
};

// Resolve the envelope token for an agent + canonical event.
// Event key wins; "*" is the fallback; undefined → plain passthrough.
export function resolveEnvelope(agentConfig, canonicalEvent) {
  const map = agentConfig && agentConfig.context_envelope;
  if (!map) return undefined;
  if (canonicalEvent in map) return map[canonicalEvent];
  return map["*"];
}

// Per-agent hook configuration metadata. Agents that support native hooks
// declare: config_file (where native hooks live), format (how to merge),
// canonical_to_native (hook name translation), timeout_unit (s or ms).
/** Canonical. */
export const HOOK_AGENTS = {
  opencode: {
    config_file: ".opencode/plugins/adlc-skills-hooks.ts",
    format: "ts-plugin",
    // Hybrid opencode 1.x (>=1.18.29 object entrypoints) + 2.x plugin: the
    // generated file default-exports { ...Plugin.define({ id, setup }), server }.
    // V1 calls server() and uses the fixed hook keys below; V2 calls setup()
    // and registers the mapped domain hooks:
    //   session_start       → V1 experimental.chat.messages.transform / V2 ctx.session.hook("context")
    //   user_prompt_submit  → V1 chat.message / V2 ctx.session.hook("prompt")
    //   pre_tool_use        → V1 tool.execute.before / V2 ctx.tool.hook("execute.before")
    //   post_tool_use       → V1 tool.execute.after / V2 ctx.tool.hook("execute.after")
    //   session_end / stop  → stop has no native session-end equivalent (skip);
    //                        session_end → event.subscribe() session.deleted side-effect
    //                        (scripts only; no context injection at teardown)
    canonical_to_native: {
      session_start: "experimental.chat.messages.transform",
      session_compact: null, // covered by the per-step messages.transform + live dedup (compaction self-heals)
      pre_tool_use: "tool.execute.before",
      post_tool_use: "tool.execute.after",
      session_end: "session.deleted",
      user_prompt_submit: "chat.message",
      stop: null,
      // file.edited has no named hook key in the plugin API (generic event
      // subscription) — generator emits an `event` handler for it and stashes
      // non-empty stdout as a pending nudge drained by messages.transform.
      file_edited: "file.edited",
    },
    timeout_unit: "s",
  },
  "claude-code": {
    config_file: ".claude/settings.json",
    format: "json-nested",
    merge_key: "hooks",
    // Claude Code schema: hooks.<Event> = [ { matcher?, hooks: [ {type, command, timeout} ] } ].
    // Flat {type, command} entries are rejected ("hooks must be an array") and silently skipped.
    matcher_groups: true,
    canonical_to_native: {
      session_start: "SessionStart",
      session_compact: null, // unmatched SessionStart fires on ALL sources incl. compact — a compact-matched second entry would double-inject
      pre_tool_use: "PreToolUse",
      post_tool_use: "PostToolUse",
      session_end: "SessionEnd",
      user_prompt_submit: "UserPromptSubmit",
      stop: "Stop",
      // Shares PostToolUse with post_tool_use; builder must accumulate both.
      // Envelope: plain stdout on PostToolUse is ignored — additionalContext
      // is the documented context-injection field.
      file_edited: "PostToolUse",
    },
    timeout_unit: "s",
    context_envelope: {
      // No "*" key: every other event keeps plain passthrough (unchanged).
      file_edited: "hookSpecificOutput",
    },
  },
  cursor: {
    config_file: ".cursor/hooks.json",
    format: "json-nested",
    merge_key: "hooks",
    canonical_to_native: {
      session_start: "sessionStart",
      session_compact: null, // no native compaction surface yet
      pre_tool_use: "preToolUse",
      post_tool_use: "postToolUse",
      session_end: "sessionEnd",
      user_prompt_submit: "beforeSubmitPrompt",
      stop: "stop",
      // postToolUse output surface unverified for tool hooks — inherits the
      // "*": "suppress" envelope, so file_edited stays a safe no-op until
      // Cursor documents a context-injection field on tool hooks.
      file_edited: "postToolUse",
    },
    timeout_unit: "s",
    // Cursor sessionStart: {"additional_context": ...} (top-level, snake_case).
    // beforeSubmitPrompt has no context output field (block/allow only), and
    // plain text on any hook fails Cursor's JSON parse — suppress the rest.
    context_envelope: {
      "*": "suppress",
      session_start: "additional_context",
    },
  },
  "github-copilot": {
    config_file: ".github/hooks/adlc-skills.json",
    format: "copilot-json",
    canonical_to_native: {
      session_start: "sessionStart",
      session_compact: null, // no native compaction surface yet
      pre_tool_use: "preToolUse",
      post_tool_use: "postToolUse",
      session_end: "sessionEnd",
      user_prompt_submit: "userPromptSubmitted",
      stop: "agentStop",
      // No documented file-edit event surface yet.
      file_edited: null,
    },
    timeout_unit: "s",
    // Copilot sessionStart: {"additionalContext": ...} (top-level).
    // userPromptSubmitted output is NOT processed (per-prompt injection
    // impossible); non-JSON stdout is discarded harmlessly — no suppress.
    context_envelope: {
      session_start: "additionalContext",
    },
  },
  codex: {
    config_file: ".codex/config.toml",
    format: "toml",
    canonical_to_native: {
      session_start: "SessionStart",
      session_compact: null, // no native compaction surface yet
      pre_tool_use: "PreToolUse",
      post_tool_use: "PostToolUse",
      session_end: "SessionEnd",
      user_prompt_submit: "UserPromptSubmit",
      stop: "Stop",
      // Codex Desktop rejects hookSpecificOutput on PreToolUse-class hooks
      // (graphify's lesson: its tool hooks are deliberate no-ops). Same
      // caution applies to PostToolUse — suppress the envelope so the
      // dispatcher emits nothing rather than breaking the tool call.
      file_edited: "PostToolUse",
    },
    timeout_unit: "s",
    context_envelope: {
      // No "*" key: every other event keeps plain passthrough (unchanged).
      file_edited: "suppress",
    },
  },
  "gemini-cli": {
    config_file: ".gemini/settings.json",
    format: "json-nested",
    merge_key: "hooks",
    canonical_to_native: {
      session_start: "SessionStart",
      session_compact: null, // no native compaction surface yet
      pre_tool_use: "BeforeTool",
      post_tool_use: "AfterTool",
      session_end: "SessionEnd",
      user_prompt_submit: "BeforeAgent",
      stop: "AfterAgent",
      // No documented file-edit event surface yet.
      file_edited: null,
    },
    timeout_unit: "ms",
    // Gemini mandates JSON-only stdout ("silence is mandatory"): plain text
    // becomes a user-facing systemMessage, never context. Inject via
    // hookSpecificOutput.additionalContext; suppress everything else.
    context_envelope: {
      "*": "suppress",
      session_start: "hookSpecificOutput",
      user_prompt_submit: "hookSpecificOutput",
    },
  },
  "qwen-code": {
    config_file: ".qwen/settings.json",
    format: "json-nested",
    merge_key: "hooks",
    canonical_to_native: {
      session_start: "SessionStart",
      session_compact: null, // no native compaction surface yet
      pre_tool_use: "PreToolUse",
      post_tool_use: "PostToolUse",
      session_end: "SessionEnd",
      user_prompt_submit: "UserPromptSubmit",
      stop: "Stop",
      // No documented file-edit event surface yet.
      file_edited: null,
    },
    timeout_unit: "ms",
    // Qwen hooks are a JSON stdin/stdout protocol (Gemini-derived).
    context_envelope: {
      "*": "suppress",
      session_start: "hookSpecificOutput",
      user_prompt_submit: "hookSpecificOutput",
    },
  },
  devin: {
    config_file: ".devin/hooks.v1.json",
    format: "json-root-nested",
    canonical_to_native: {
      session_start: "SessionStart",
      session_compact: null, // no native compaction surface yet
      pre_tool_use: "PreToolUse",
      post_tool_use: "PostToolUse",
      session_end: "SessionEnd",
      user_prompt_submit: "UserPromptSubmit",
      stop: "Stop",
      // No documented file-edit event surface yet.
      file_edited: null,
    },
    timeout_unit: "s",
    // Devin hooks.v1.json: JSON stdout protocol; additionalContext is the
    // documented injection field for SessionStart/UserPromptSubmit.
    context_envelope: {
      "*": "suppress",
      session_start: "hookSpecificOutput",
      user_prompt_submit: "hookSpecificOutput",
    },
  },
  "tabnine-cli": {
    config_file: ".tabnine/agent/settings.json",
    format: "json-nested",
    merge_key: "hooks",
    canonical_to_native: {
      session_start: "SessionStart",
      session_compact: null, // no native compaction surface yet
      pre_tool_use: "BeforeTool",
      post_tool_use: "AfterTool",
      session_end: "SessionEnd",
      user_prompt_submit: "BeforeAgent",
      stop: "AfterAgent",
      // No documented file-edit event surface yet.
      file_edited: null,
    },
    timeout_unit: "ms",
    // Tabnine is Gemini-hooks-compatible (JSON-only stdout).
    context_envelope: {
      "*": "suppress",
      session_start: "hookSpecificOutput",
      user_prompt_submit: "hookSpecificOutput",
    },
  },
  antigravity: {
    config_file: ".agents/hooks.json",
    format: "antigravity-json",
    hook_name: "adlc-skills",
    canonical_to_native: {
      session_start: "SessionStart",
      session_compact: null, // Antigravity hooks.json has no compaction event; do not abuse PreInvocation
      pre_tool_use: "PreToolUse",
      post_tool_use: "PostToolUse",
      session_end: "Stop",
      user_prompt_submit: null, // PreInvocation fires on every model call, not per user prompt
      stop: null, // covered by session_end -> Stop (single execution-loop stop hook)
      // PostToolUse only accepts {} or {"overwriteResult": "..."} — no injectSteps.
      file_edited: "PostToolUse",
    },
    timeout_unit: "s",
    // Antigravity parses hook stdout strictly with protojson (camelCase).
    context_envelope: {
      "*": "suppress",
      session_start: "antigravity-session-start",
      pre_tool_use: "antigravity-pre-tool-use",
      post_tool_use: "antigravity-post-tool-use",
      file_edited: "antigravity-post-tool-use",
      session_end: "antigravity-stop",
    },
  },
};

/** @deprecated Use HOOK_AGENTS. */
export const EVENT_AGENTS = HOOK_AGENTS;

// ── MCP install ────────────────────────────────────────────────────────
// Per-agent metadata for `adlc-cli mcp install`: .mcp.json is the single
// standard declaration of MCP servers; each row describes how to materialise
// those servers in the agent's own config shape.
//   target_files   — candidate config paths, project-relative; first existing
//                    wins (resolution lives in the install engine).
//   section        — the key/section holding the server map in that file.
//   format         — the entry shape to write: how the server block is
//                    written for that target.
//   var_syntax     — the string rewriting for ${VAR}: how ${VAR} is rendered.
//                    Independent of format; the two can vary separately:
//                      "passthrough" — unchanged (claude-code IS the standard)
//                      "env-braces"  — {env:NAME} (opencode)
//                      "env-vars"    — env_vars = ["NAME"], inherited from the
//                                      parent process; no string substitution
//                                      (codex)
//                      "env-prefix"  — ${env:NAME} (cursor)
//   has_off_switch — whether the target has a field that disables a server
//                    (codex/opencode: enabled = false). claude-code has none:
//                    `disabled` has no effect in .mcp.json and deleting the
//                    entry is the only real off switch (design spec, settled
//                    decision 3).
export const MCP_AGENTS = {
  "claude-code": {
    target_files: [".mcp.json"],
    section: "mcpServers",
    format: "claude",
    var_syntax: "passthrough",
    has_off_switch: false,
  },
  opencode: {
    target_files: ["opencode.json", ".opencode/opencode.json"],
    section: "mcp",
    format: "opencode",
    var_syntax: "env-braces",
    has_off_switch: true,
  },
  codex: {
    target_files: [".codex/config.toml"],
    section: "mcp_servers",
    format: "codex",
    var_syntax: "env-vars",
    has_off_switch: true,
  },
  cursor: {
    target_files: [".cursor/mcp.json"],
    section: "mcpServers",
    format: "cursor",
    var_syntax: "env-prefix",
    has_off_switch: false,
  },
};

export function getMcpAgent(key) {
  const normalized = key === "claude" ? "claude-code" : key;
  return Object.hasOwn(MCP_AGENTS, normalized) ? MCP_AGENTS[normalized] : null;
}

export function getHookAgentConfig(agentKey) {
  return HOOK_AGENTS[agentKey] || null;
}

/** @deprecated Use getHookAgentConfig. */
export function getEventAgentConfig(agentKey) {
  return getHookAgentConfig(agentKey);
}

export function getHookCapableAgents() {
  return Object.keys(HOOK_AGENTS);
}

/** @deprecated Use getHookCapableAgents. */
export function getEventCapableAgents() {
  return getHookCapableAgents();
}

// Marker injected into every native hook entry we generate, so idempotent
// merge and surgical teardown can identify our entries without a manifest DB.
/** Canonical. */
export const HOOK_MARKER = "_adlc_skills_cli";
/** @deprecated Use HOOK_MARKER. */
export const EVENT_MARKER = HOOK_MARKER;

// Path where the generic dispatcher is shipped inside a project.
export const DISPATCHER_REL = ".agents/dispatcher.mjs";

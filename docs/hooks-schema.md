# `.hooks.json` Schema

> `.events.json` with an `events` key still reads as a deprecated alias until v3.

A `.hooks.json` file at the root of a skills repo declares which skills should auto-trigger on agent lifecycle hooks. When `adlc-skills-cli add` installs skills from a repo, it reads this manifest and generates per-agent native hook configurations.

Repos without `.hooks.json` are handled gracefully — commands are generated, hooks are skipped silently.

## opencode 1.x + 2.x hybrid plugin

The opencode hook target is a single hybrid TypeScript plugin
(`.opencode/plugins/adlc-skills-hooks.ts`, id `adlc-skills-hooks`): it
default-exports `{ ...Plugin.define({ id, setup }), server }`. OpenCode 1.x
(>= 1.18.29, which added object entrypoints) calls `server()` and uses the
V1 hook keys (`experimental.chat.messages.transform`, `chat.message`,
`tool.execute.before/after`, generic `event` for `file.edited`); OpenCode 2.x
calls `setup()` and registers the mapped domain hooks (`session.hook("context")`,
`session.hook("prompt")`, `tool.hook("execute.before/after")`,
`event.subscribe()`). Both paths call the same shipped dispatcher
(`.agents/dispatcher.mjs`), so skill behavior is identical. The generated file
imports from `@opencode/plugin` — the project needs that package installed
where opencode resolves plugin imports (e.g. `.opencode/package.json`).
OpenCode 1.x older than 1.18.29 cannot load the hybrid file; upgrade to use hooks.

## Antigravity (`.agents/hooks.json`)

The Antigravity hook target writes a managed top-level hook entry named
`"adlc-skills"` into `.agents/hooks.json` (preserving unrelated sibling hook
names; deleting `.agents/hooks.json` on teardown only if no sibling hooks
remain). No non-schema marker keys are written because Antigravity parses
`hooks.json` and hook stdout strictly with protojson (camelCase).

- **`session_start` → `SessionStart`** (flat): wraps non-empty stdout in
  `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}`; empty stdout
  emits `{}`.
- **`session_compact`** → unsupported (skipped; `PreInvocation` fires before
  every model call and is not abused for compaction).
- **`pre_tool_use` → `PreToolUse`** (grouped): maps matcher tokens
  `write` → `write_file`, `edit` → `edit_file`, `bash` → `run_command`
  (case-insensitive on `|`-delimited exact tokens; custom regexes stay
  unchanged). Normalizes `toolCall.name` / `toolCall.args` (`Path`,
  `CommandLine`) to the guard contract stdin JSON, honors
  `mode: "log-only" | "enforce"` (plus fail-closed unattended when
  `ADLC_RUN_ID` is set / fail-open attended), and always emits
  `{"decision":"allow"}` or `{"decision":"deny","reason":"..."}` with exit
  `0` (user/workspace `PreToolUse` fails open on non-zero exit).
- **`file_edited` / `post_tool_use` → `PostToolUse`** (grouped, default
  `file_edited` matcher `write_file|edit_file`; both canonical events
  accumulate under `PostToolUse`): returns `{}` because Antigravity
  `PostToolUse` only accepts `{}` or `{"overwriteResult":"..."}` (it cannot
  inject nudges directly).
- **`user_prompt_submit` and `stop`** → `null` (`PreInvocation` fires on every
  model call rather than per user prompt; `session_end` owns `Stop` to avoid
  double-firing).
- **`session_end` → `Stop`** (flat): skips script execution when
  `continuationActive === true` to prevent continuation loops, and always
  emits `{"decision":"allow"}`.
- **Timeout buffer**: generated `hooks.json` entries add a `+5s` buffer over
  the handler timeout passed to `dispatcher.mjs` so the dispatcher can handle
  child timeouts and emit an unattended `deny` verdict before Antigravity kills
  the hook process (matching OpenCode's buffer).
- **Cross-platform command validation**: Antigravity executes `command` via
  `sh -c` on Unix and `cmd /c` on Windows. `buildAntigravityCommand` rejects
  control characters, newlines, and shell/`cmd` metacharacters
  (`%!^"'`$\&|<>;()`), keeps safe tokens unquoted, and double-quotes
  `skillsDir` only when spaces are present and all characters pass the strict
  allowlist.
- **Working directory**: Antigravity runs hook commands with CWD set to
  `.agents/`; generated commands invoke `node dispatcher.mjs ...` and the
  dispatcher resolves `projectRoot` from `stdin.cwd`, falling back to the
  parent directory of `.agents/` when `stdin.cwd` is absent or is a
  subdirectory lacking the skills directory.
- **CLI behavior (`commands_dir: null`)**: Antigravity loads skills and
  `hooks.json` directly (no slash-command directory). `adlc-cli skills add`,
  `update`, and `remove` skip command-file operations when `commands_dir` is
  `null` while still installing, regenerating, and removing `.agents/hooks.json`
  and `.agents/dispatcher.mjs`.
- **Global installs (`-g`)**: `~/.gemini/config/skills` is rejected by
  `buildAntigravityCommand` because `~` is outside `ANTIGRAVITY_SAFE_PATH` (and
  `dispatcher.mjs` does not `expandTilde`).

## Schema

```json
{
  "hooks": {
    "<canonical_hook>": [
      {
        "skill": "<skill-name>",
        "description": "<human-readable description>",
        "timeout": <seconds, default 60>,
        "matcher": "<tool-name regex, for tool events>"
      }
    ]
  }
}
```

### Fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `skill` | yes | string | Skill name (must match `SKILL.md` frontmatter `name`) |
| `description` | no | string | Human-readable description of what the hook does |
| `timeout` | no | number | Timeout in seconds (converted to ms for gemini/qwen/tabnine). Default: 60 |
| `matcher` | no | string | Tool-name regex for `pre_tool_use`/`post_tool_use` hooks. Default: `*` (all tools) |

### Canonical hooks

| Hook | Fires when | Payload (stdin) | Body path |
|-------|-----------|-----------------|-----------|
| `session_start` | Agent session begins | `{}` | yes |
| `session_compact` | Harness compacts/summarizes history (post-compaction re-injection) | `{}` | yes |
| `user_prompt_submit` | User sends a prompt | `{ "prompt": "..." }` | yes |
| `pre_tool_use` | Before a tool call | `{ "tool": "...", "args": {} }` | no (script only) |
| `post_tool_use` | After a tool call | `{ "tool": "...", "result": {} }` | no (script only) |
| `session_end` | Session ends (OpenCode: `session.deleted` event subscription; scripts only, no context injection) | `{}` | no (script only) |
| `stop` | Agent stops | `{}` | no (script only) |

## Example: adlc-team-skills

```json
{
  "hooks": {
    "session_start": [
      {
        "skill": "team-boot",
        "description": "Bootstrap session with team constitution and PDR/ADR context",
        "timeout": 60
      }
    ],
    "user_prompt_submit": [
      {
        "skill": "team-discover",
        "description": "Fetch relevant personas, rules, PDRs, and ADRs for the current prompt",
        "timeout": 30
      }
    ]
  }
}
```

## Example: multiple skills per hook

```json
{
  "hooks": {
    "session_start": [
      { "skill": "using-superpowers", "description": "Load skill orientation" },
      { "skill": "team-boot", "description": "Load team context" }
    ]
  }
}
```

Each skill gets its own native hook entry — both fire on session start.

## Example: tool hooks with matchers

```json
{
  "hooks": {
    "pre_tool_use": [
      { "skill": "audit-write", "matcher": "write|edit", "timeout": 10 },
      { "skill": "audit-bash", "matcher": "bash", "timeout": 10 }
    ]
  }
}
```

## How the dispatcher resolves skills

When a native hook fires, it calls:
```
node .agents/dispatcher.mjs <hook> <skill> <skills_dir> <timeout>
```

The dispatcher:
1. Resolves `<skill>` → finds `SKILL.md` in `<skills_dir>` (by directory name or frontmatter `name`)
2. Parses the frontmatter
3. **If `scripts:` present** → runs the script (sh/ps/py variant) with stdin payload → stdout
4. **Else if body-injection hook** (`session_start`, `user_prompt_submit`) → outputs the skill body → stdout
5. **Else** → logs "no script" and exits 0 (fail-open)

The stdout is captured by the agent's native hook and injected as session context.

## Adding `.hooks.json` to your skills repo

1. Create `.hooks.json` at the repo root
2. Declare hooks mapping to skill names (skills must exist in the repo's `skills/` directory)
3. Optionally add `scripts:` blocks to skills that need deterministic execution
4. When users run `adlc-skills-cli add <your-repo> -a <agent>`, hooks are auto-wired

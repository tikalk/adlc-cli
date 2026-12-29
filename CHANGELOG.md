# Changelog

## [2.19.0] - 2026-12-28

### Added

- **Per-step log capture into the git run ref** (#143, adlc-workspace#387) — `captureStepLog()` writes redacted `steps/<step>.log` entries capped by `ADLC_STEP_LOG_MAX_BYTES` (default 5 MiB) with UTF-8 boundary-safe head+tail truncation, indexes `storage`/`truncated`/`original_size` in `recordArtifact()`, and fails soft (`unavailable`) without altering step or run exit status.
- **`workflow ref push <run_id>` union-merge run-ref push** (#146, adlc-workspace#388) — `pushRunRefMerged()` lets the review lane push `refs/factory-runs/<run_id>` by staging a copy, capping `steps/*.log` with `stepLogMaxBytes()`/`truncateLog()`, redacting (`redactRunDir`), fetching and union-merging remote-only paths with a traversal guard (local pod wins collisions), then hashing and force-pushing. Push failures warn and exit 0 (fail-soft); a missing run dir or invalid run id exits 3 (`REF_PUSH_NO_RUN_DIR`).

### Fixed

- **`pre_tool_use` verdict recovery and fail-closed unattended enforcement** (#152) — recover exit-1 `deny` verdicts in V1 and V2 `pre_tool_use` handlers, isolate V1 `tool.execute.after` from `_guardAct`, fail closed on malformed non-empty guard stdout and non-zero exit with `allow`/`warn` when enforcing and unattended (`mode: enforce` + `ADLC_RUN_ID`; `log-only` stays fail-open), and skip the runtime TS plugin suite when `--experimental-strip-types` is unavailable (Node < 22.6).
- **Pushed run records stay valid JSON after redaction** (#151, adlc-workspace#373) — masking an auth header (`Authorization`, `PRIVATE-TOKEN`, `X-Api-Key`) could swallow the closing quote and the keys after it in one-line JSON and JSONL, and a masked object key broke the file too. `.json` files and `.jsonl` lines are now redacted string by string, also inside JSON held in a string, so what parsed before still parses. Text after a secret is kept when the end of the secret is certain; otherwise the rest of the string is masked. Files with nothing to redact are pushed byte for byte, and content that does not parse keeps the text redaction.
- **Shell step transcript capture and opencode session dump fallback** (#132, adlc-workspace#368, ADR-548) — capture the real `sessionID` from opencode JSONL stdout events (`run.mjs`) and pass it through `agent.mjs` to `captureStepTranscript()`; add a directory-scoped 24-hour `resolveSessionByDirectory()` fallback across `session_v2` and `session` (picking the freshest row across whichever tables exist); probe 1.x (`message` + `part`) before 2.x (`session_message`) store layouts in `defaultSessionQuery()`; wire `emitStepTranscript()` into `shell.mjs` exit paths to write `steps/<step>.stdout.log`; and treat `sessionId: null` as no session dump in `agent.mjs` (passed from `shell.mjs`) so shell steps never inherit a previous agent session's `session.jsonl`.

### Security

- **Harden default opencode profile and agent child env filtering** (#139, GL-364) — remove `--dangerously-skip-permissions` from the default `opencode` `RUN_PROFILES` args (`src/registry.mjs`), and strip credential-matching env vars (`CREDENTIAL_PATTERNS`, e.g. `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AZURE_*`, `GCP_*`, `PRIVATE_KEY*`, `SECRET*`, `PASSWORD*`, `TOKEN*`) from agent child processes after merging `profile.envVars` (`src/run.mjs`), keeping `AGENT_ENV_KEEP` (`LITELLM_BASE_URL`, `LITELLM_API_KEY`, `GITLAB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`) and provider model keys so launched agents stay authenticated. Env filtering is hygiene, not credential isolation (broker follow-up: `adlc-workspace#521`).

### Docs

- Child-repo PR review verdict sentence (#154, adlc-workspace#482, adlc-workspace#250).

## [2.18.0] - 2026-12-27

### Added

- **`pre_tool_use` enforce mode** (#147) — a hook declared `mode: enforce` blocks the tool call when the dispatcher's verdict is `deny` (opencode: `tool.execute.before` throws with the reason). The default stays `log-only`, which only records verdicts; any other value falls back to `log-only`. The dispatcher now gets the call as JSON (`tool`, `path`, `command`, `attended`).
- **Local runners settle the run at its end** (#148, adlc-workspace#467) — each bundled factory runner ends with a `settle` shell step that calls the factory-runbook skill's `settle-run.sh` once, after the run and its checks, never after a supervised `--plan` phase or a gate wait.

### Fixed

- **`gemini` and `gemini-cli` are aliases of each other** (#149) — the agent registry names Gemini `gemini-cli` and the run profiles name it `gemini`, but `workspace setup -a <agent>` uses one value for both its skill installs and its `commands:` / `goal` (`agent run`). A workspace with `commands:` could not be set up for Gemini with either name (`unknown agent "gemini"`, or `Unsupported agent for run: "gemini-cli"`). Both names now work on both sides, and a per-agent step setting (`model:` / `mode:`) keyed by either name applies to both.
- **Settle step uses the sibling steps' `cmd.exe`-safe `node -e` form** (#148).

### Docs

- Workspace review policy sentence (#140, adlc-workspace#400).

## [2.17.1] - 2026-12-21

### Fixed

- **opencode agent steps run again** (#137) — 2.17.0 passed `opencode run --session <runId>-<stepId>`, but `--session` only continues a session opencode already has, so every opencode agent step exited 1 at once ("Session not found"). The flag is no longer passed. Per-step transcripts keep their stdout leg; the session leg stays empty until the session id opencode reports is recorded instead.

## [2.17.0] - 2026-12-20

### Added

- **`workspace sync-mr <group/project!iid | owner/repo#n> <head-sha>`: a review pod reviews from the workspace checkout** (#128, adlc-workspace#297) — puts a workspace code repo on a merge request's or pull request's exact head, detached, fetched by SHA (GitLab and GitHub alike). The code repos are the `workspace.git` entries of `.adlc/workspace.yml`, minus entries under `.adlc/`; `.gitmodules` is not read, so a workspace without submodules works too. A listed repo that is a submodule is populated with `git submodule update`; any other must already be cloned. The parent's recorded pointer is never staged. An MR of the workspace's own repo gets an isolated worktree, `.adlc/worktrees/factory-review-<sha7>`, so the root stays on the base branch's policy files. `workspace setup` runs it at startup in a review pod (a `/factory-review --pr … --head …` instruction); a malformed review pod fails setup loudly. Exit codes: 0 synced, 1 git failed or the repo is not cloned, 2 usage or an unreadable workspace file, 3 not a code repo of this workspace.
- **`trigger render --backend argo-events`** (#124, adlc-workspace#147, ADR-511) — reads `factory.triggers` from `.adlc/workspace.yml` and prints the `workspaces.<name>.collectors` Helm values, passing an `open` block through when set. Fail-closed on an unknown kind, workflow or name, a bad `rateLimit` unit, non-positive integers, missing allowlists or a long workspace name.
- **Per-step transcripts** (#123, M25 G1, adlc-workspace#175) — each step's stdout and agent session dump are recorded next to the run, redacted at capture, capped at 5 MB a file and 20 MB a run ref (over the cap: trimmed, with a `trimmed` retention class). Recording never fails a step.
- **Per-step memory sampler and live event tee** (#126, adlc-workspace#299 step 1) — every 5 s a cgroup-v2 + agent-process RSS row goes to `steps/<id>.mem.jsonl`, and each agent output line, timestamped and redacted, to `steps/<id>.events.jsonl`. Both are mirrored to stderr, so the pod log keeps the window before an OOM kill, and both count toward the run ref cap.

### Fixed

- **Slack variables no longer reach the coding agent** (#131, adlc-workspace#288) — agent spawns and shell steps drop the Slack token variables through one shared helper; a profile's `envVars` cannot add them back. The runtime half (agentic-container) is a separate follow-up.
- **A skill name cannot write outside the project** (#129) — `skills add` and `skills update` reject a skill whose `name:` is not a plain file name (separators, `..`, absolute, UNC, drive or NUL), and the final command path must stay inside the agent's commands directory. The skill is skipped with a warning and the command exits non-zero; other skills still install.
- **Masking an auth header keeps a one-line JSON file valid** (#125, adlc-workspace#284) — the redactor no longer eats the closing quote of a JSON string, so a parked run's `state.json` parses after redaction and the run can resume. Runs already broken this way are not repaired.
- **Transcript redaction stays fast on large sessions** (#123) — an oversized session is trimmed before it is redacted, and the URL-credentials pattern is bounded, so redaction no longer hangs.

## [2.16.0] - 2026-11-24

### Added

- **`workflow summary <run_id> [--json]`: one end-of-run message** (#119, adlc-workspace#66) — built from the run's own files (`state.json`, `inputs.json`, `log.jsonl`), no network: the outcome and duration, the issue and dispatch, the failing step and its error, every MR/PR link of every step (`mr_url`, `mr_urls`), the conclusion (`execute`'s wins), each gate's answer and who gave it, one line per step, and resumes. Step text is redacted, one line and capped; the text fits one chat message, with `& < >` escaped and `@here`/`@channel`/`@everyone` broken. A gate line needs the engine-recorded step type `gate`. `--json` prints the same data plus `text`. A relay (the agentic-container runtime) posts it in the run thread.
- **Gates record who answered** (#119) — a gate that was paused and is answered through its verdict input in this run/resume call records `answered_by` from `ADLC_ANSWERED_BY` (a plain id, never starting with `@`). A verdict preset at the start, or one a second gate shares, is not credited. `choice`, `answered_by` and `auto_passed` are now reserved in step output, so no step can supply a gate's fields.
- **`workspace setup` runs `devcontainer up` when the project declares one** (#93, adlc-workspace#101, ADR-386-amendment-3) — after the directories and before skills: `.devcontainer/devcontainer.json`, else `.devcontainer.json`, else skipped. It shells out to the real devcontainer CLI (no emulation), propagates its exit code, forwards SIGTERM/SIGINT, and fails setup fast on a non-zero exit; `--dry-run` prints the command only. A project with a declaration needs the devcontainer CLI on PATH, otherwise setup fails with "devcontainer CLI not found".

## [2.15.1] - 2026-11-23

### Fixed

- **A step that concludes `blocked:` ends the run** (#118, adlc-workspace#167) — an agent step that exited 0 with a `blocked:` conclusion (for example `factory-mission --plan` refusing on the dependency gate) completed, so the next gate paused with nothing to approve and an approval started `execute` on a refused mission. The step now fails with the conclusion as its error: the run ends `failed` and `workflow run` exits 10, a logical failure that a lane does not retry. The refusal is read from the raw output file before validation, so an invalid sibling field cannot drop it; the error is redacted and kept on one line. Only a gate's boolean `aborted: true` now ends a run `aborted`, so agent-written output can never select that state. Other conclusions are unchanged.
- **Gates on a target-branch run compare against that branch** (#114) — a run with a target branch (`ADLC_TARGET_BRANCH`, else the `target_branch` input, else `WORKFLOW_INPUTS.target_branch`) builds the gate's decision list against `origin/<target>` first, fetching it once if a `--single-branch` clone lacks it. Before, such a run had no `origin/main` to compare against and every gate said "Decision list unavailable: no target branch". The name must be a plain git branch name; anything else is ignored. Runs without a target branch are unchanged.

## [2.15.0] - 2026-11-22

### Added

- **Gates show an agent-composed payload** (#113, adlc-workspace#164) — a step before a gate may write `runs/<run_id>/gate-payloads/<gate_id>.json` (`summary`, optional `title`, up to 8 `sections`, up to 8 http(s) `artifacts`). Agent steps get `ADLC_GATE_PAYLOADS` and `ADLC_UPCOMING_GATES` (every gate still ahead, wherever it is nested). The gate renders the payload under the first line of its message, capped at 30 lines / 2000 characters; a gate with `payload: true` notes `(no agent payload)` when the file is missing, and an invalid file always shows why. The approval is bound to the shown payload (`gate_payload_sha`): a changed payload re-pauses the gate, after the moved-HEAD halt; a reject is always honoured.
- **`context.on_empty: pass` on decision gates** (#106) — a gate that lists decision records completes by itself when the list was built and is empty. Opt-in; unset keeps today's behaviour.
- **Pin the skills installer** (#105) — `ADLC_SKILLS_PACKAGE=skills@<x.y.z>` pins the `npx skills` installer; anything but an exact version is ignored with a warning.
- **Bundled `factory` spec gate and intent phase** (#111) — the bundled workflow (2.1.0) gains the blocking spec gate with an early draft MR, and an intent phase through `factory-intent` with a single `gate-intent-decisions` record gate.

### Changed

- **`hooks` is the canonical name** (#112) — `.hooks.json` (top-level `hooks`) replaces `.events.json`; `events` keeps working as a deprecated alias until v3, and `.hooks.json` wins when both exist. Install and teardown remove the legacy opencode plugin.
- **Bundled `factory` workflow calls only existing skills and fails closed** (#104) — preflight → plan → plan gate → implement → proof of work → completion gate; a missing helper script fails the step instead of skipping it. The execute step's limit is one hour (#107).

### Fixed

- **Fast agent failures are retryable** (#110) — an agent that exits non-zero within 60 s of spawn is an infrastructure failure: the run exits 1 (the lane retries) instead of 10. Step time-out kills stay logical failures.
- **A step time-out says so** (#107) — the error names the step and the limit in seconds.
- **A run that throws exits 10** (#108) — an engine error while running a step saves the run failed and exits 10, so the lane no longer retries an error that cannot succeed.
- **Run state is pushed at once after an answered gate** (#109) — the step after a gate is saved to the remote without the 60-second throttle, so a lost pod no longer restores to an already-answered gate.
- **Claude Code hooks are emitted as matcher groups** (#94) — generated hooks were flat entries that Claude Code silently skipped.
- **Workspace setup re-runs are idempotent** (#91) — setup's own change to `.adlc/init-options.json` no longer blocks `--link` on a second run.

## [2.14.0] - 2026-11-19

### Added

- **Agent steps pause on a question** (#97, adlc-workspace#148) — after exit 0, a valid `runs/<run_id>/questions/<step_id>.json` (`ADLC_STEP_QUESTION`; `summary` plus 1–3 `questions`) makes the step return `PAUSED` with `gate_paused{kind: "question", answer_input: "answer_<step_id>", payload, head_sha}` instead of completing. `workflow resume <run_id> --input answer_<step_id>=…` re-runs the same step with the append-only answers file in `ADLC_STEP_ANSWERS` (and `ADLC_ANSWERED_BY`). `answer_*` inputs are free text: they need no declaration, are never enum-coerced, and a gate may not use one as `verdict_input`. Caps: 3 questions per payload and 3 pauses per step per run, then `blocked: question budget exhausted`. An invalid payload keeps today's `COMPLETED` with a `question_warning`. A stale question file is cleared before each run. The engine still makes no Slack or tracker calls.
- **Question payload keeps the run's `mr_url`** (#98, adlc-workspace#150) — a plain `http(s)://` URL (case-insensitive scheme, no whitespace or `<>|`, at most ~2 KB) survives into the paused payload so the runtime can link the draft MR; anything else is dropped without blocking the pause.
- **`factory-supervised` publishes the spec before its gate** (#96) — new `run-branch` and `publish-spec` steps check out the mission branch and open or reuse the early draft MR via the installed `factory-runbook` helpers (clean skip when they are not installed; fail closed on a helper error). `gate-spec` now declares `context.records` (`.adlc/drafts/{adr,pdr}/*.md`, `since: last_approved`) and links the draft MR, so the approval shows what is being approved.
- **Reference-only skills get no command file** (#89, ADR-507) — `reference-only: true` frontmatter skips command generation in `skills add` (with a `Skipped N reference-only skill(s)` line) and removes a stale generated command on `skills update`; user-authored files are left untouched.

## [2.13.0] - 2026-11-18

### Changed

- **Workspace init/link runs from the skill's scripts, not an agent** (#90) — `workspace setup` now runs `skills.sources` before init, then executes the installed `workspace` skill's `setup-workspace.sh --json` and `workspace.sh --json --link` directly. Missing `.gitignore` rules it reports are appended (never removed) and committed. `workspace.sh` exits 0 even when a repo fails to link, so setup reads `ERROR_COUNT` from its JSON and fails on it. Falls back to the agent-led `Run /workspace --init --link` path only when the skill is not installed (or on Windows).

### Fixed

- **Empty submodule folders are populated instead of skipped** (#90) — a non-recursive workspace clone leaves every submodule as an empty folder, and `workspace.git` logged `(exists, skipping clone)` for all of them, so `team setup` failed with every team-ai-directives file `MISSING` unless the agent happened to run `git submodule update`. Only non-empty paths are skipped now: an empty folder registered in `.gitmodules` gets `git submodule update --init -- <path>` at the pinned commit, and any other empty folder is cloned into. `isEmptyDir` uses `lstat`, so a symlink never counts as empty.

## [2.12.1] - 2026-11-09

### Fixed

- **Truncated output before process exit** (#87) — `bin/adlc-cli.mjs` and `bin/adlc-skills-cli.mjs` now flush stdout/stderr before exiting (`process.exit()` drops writes still queued in libuv; stdout to a pipe is asynchronous on POSIX). Previously large output could be silently truncated on platforms with a small pipe buffer (macOS lost the tail of `workflow help` in the v2.12.0 Publish run, failing CI and skipping the npm publish). The standalone hook dispatcher (`src/dispatcher.mjs`) writes injection bodies synchronously for the same reason.

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.12.0] - 2026-11-09

### Added

- **Durable run transport on remote refs** (#82) — run refs sync to `origin` on every state transition (throttled via `ADLC_WORKFLOW_PUSH_INTERVAL`, default 60s, `0` = every transition; exit paths push unconditionally). Pushes go through a throwaway staging copy: the wire is redacted, machine-local files (`lease.json`, `.push-ts`) never leave the host, and the local run dir keeps raw values for resume. Symlinks are never followed into pushed trees.
- **Trace bundle v1** (#83) — every run carries `trace/{manifest,events,artifacts}`: ADR-362 event envelopes with canonical types, a manifest recording run-start and post-step SHAs, and content-addressed artifacts. Fail-closed retention (failed runs keep the full bundle; successful runs degrade to manifest-only unless `ADLC_TRACE_SUCCESS_SAMPLE_RATE` samples the run for full retention). Mid-run event streams stay off the remote until a terminal state.
- **Cross-session e2e verification** (#84) — a repeatable drill in `npm test` driving two separate adlc-cli sessions in two clones of one remote (run → pause → park → restore → resume → completed), asserting transport, redaction, envelope and retention invariants end to end.
- **`workflow board` — factory pane of glass v1** (#85) — one view over all factory runs: local run dirs plus remote `refs/factory-runs/*` fetched namespaced (`refs/remotes/<remote>/…`, never touching local refs), with status, current step, trace outcome/retention, and issue ref. `--format json` emits the machine contract for the future dashboard; degrades to a local-only board (warning, exit 0) when the remote is unreachable.

### Security

- **Command injection via `--remote` in `workflow board`** (#85) — remote names are validated by the same `checkRemote` guard as park/restore before reaching `git fetch`; the inline `--remote=--upload-pack=<cmd>` attack form is rejected with a usage error (exit 1).

## [2.11.0] - 2026-11-07

### Added

- **Agent-agnostic collapsed-Markdown format guard** (#80) — deterministic
  detector, reflow, and `format check` / `format fix` CLI for collapsed
  single-line Markdown in agent artifacts. Agent run streams guarded live
  (`stream-guard`), transcript audit (`audit.mjs`) flags violations, and CI
  enforces artifact formatting with LF-pinned fixtures for Windows.

## [2.10.0] - 2026-11-05

### Added

- **Stale-context refresh on session start** (#77) — `session_start` handlers
  re-run boot on cache hits and replace the exact previously injected text by
  identity, so fresh counts land in place instead of stale caches or duplicated
  blocks. `file.edited` events invalidate the shared session_start cache in
  both V1 and V2 paths, and unrelated injected content is never touched.

## [2.9.1] - 2026-11-04

### Fixed

- **skills add preserves workspace primary agent** (#74) — `writeAgent`
  first-write-wins: adding skills for a secondary agent no longer silently
  retargets `.adlc/init-options.json` agent.

## [2.9.0] - 2026-11-04

### Added

- **Factory issue-to-PR workflows and per-agent model/mode support** (#72) —
  bundled `factory-autonomous` and `factory-supervised` workflows. Per-agent
  model and mode options for workflows and CLI runs. Support for `codex` run profile.
- **OpenCode session_end evaluation goldset and grader** (#68) — published
  EVAL-001 criterion, goldset, and deterministic Tier-1 code-based grader for
  OpenCode `session_end` mapping to `session.deleted` lifecycle events (ADR-479).

## [2.8.0] - 2026-11-03

### Added

- **Declarative workflows + catalog** (#70) — the bundled `factory` workflow
  ships as `workflows/factory/workflow.yml` with a `workflows/catalog.json`
  index (published in the package). `WorkflowEngine.loadWorkflow` resolves a
  source in order: https URL → local `.yml`/`.yaml` path → installed
  (`.adlc/workflows/<id>/workflow.yml`) → bundled catalog. New commands:
  `adlc-cli workflow search [query]`, `adlc-cli workflow add <id|url> [--as <name>]`
  (writes the workflow and records it in `.adlc/workflows/workflow-registry.json`,
  symlinked registries refused, atomic replace), and `adlc-cli workflow list`.

### Changed

- `loadWorkflow` is now async for every source; internal callers await it.
  `src/workflow/builtins.mjs` is removed (the factory definition is the YAML
  asset above; no compatibility shim).

### Security

- Remote workflows (which carry `run:` shell steps) require `https:`; plain
  `http:` is accepted only for loopback hosts. Redirects are followed manually
  — every hop is re-validated, capped at 5 hops, under one 30 s deadline and
  the 5 MB size limit.

### Fixed

- `.gitattributes` forces LF on workflow YAML so Windows checkouts and tests
  match the bundled definition byte-for-byte.

## [2.7.0] - 2026-10-31

### Added

- **`team setup --directives <url> / --format` + deterministic wire** (#65) —
  `--directives` accepts https URLs (clone-then-wire), `--format` is parsed
  with a non-TTY fail-loud guard, credentialed-clone hygiene, stale-dest
  guard, and POSIX/Windows/macOS tmpdir handling. `team setup`/`team update`
  chain the MCP install for the configured agent.

### Fixed

- **OpenCode `session_end` delivery via `session.deleted`** (#66) —
  `resolveEvents()` no longer drops the canonical `session_end` for OpenCode;
  it maps to the native `session.deleted` lifecycle event with fire-and-forget
  dispatcher side-effect runners in both plugin entrypoints (V1 generic
  `event` handler + V2 `ctx.event.subscribe()` loop). `session.deleted` and
  `file.edited` type-guard their own native types so the streams never mix.
  Teardown output is scripts-only (no context-injection target post-session).

## [2.6.0] - 2026-10-29

### Added

- **`adlc-cli mcp install [DIR] --agent NAME`** — materialise the project's
  `.mcp.json` into each named agent's own MCP config (`claude-code`,
  `opencode`, `codex`, `cursor`; `claude-code` is a no-op — the standard is
  its file). A name in `.mcp.json` is tool-owned and regenerated on each run;
  the off switch is `disabled: true` in `.mcp.json`, which the tool never
  rewrites. Exit 0 only when every named agent is configured; refusals and
  target-level errors fail the run with exit 1, and an entry that cannot be
  fully expressed is never half-written. A copy-once gap report prints drift
  against the team's `.mcp.json` as warnings on stderr, never changing the
  exit code. JSON targets are normalised to 2-space indent on first write.
  `team setup` and `team update` now chain the install for the configured
  agent (before the agent session and the repair pass respectively); the
  chained run behaves exactly like the standalone command — gap report
  included — and an MCP failure aborts the team command with exit 1.
  Note: an `init-options.json` that records no agent now fails `team update`
  loudly at the chained install (previously such a hand-maintained file
  completed); run `adlc-cli team setup` or pass `-a` to record the agent.
  This also fixes `team update` exiting 1 after a successful repair: the
  repair script's exit status is now honoured (`0` was coerced to `1`).

## [2.5.0] - 2026-10-28

### Added

- **Provider transport interface + coder adapter.** `workspace setup`,
  `agent run`, and `workflow run` accept `--provider coder` and route through
  a run-level transport (ADR-443); the live SSH transport is the default, a
  mock is opt-in for offline tests (`ADLC_CODER_MOCK=1` or an injected
  transport). Commands that ask for a remote workspace never silently fall
  back to a mock or a local run. ([#47], `ee19788`)
- **Remote `workspace setup`**: validates the workspace file, resolves and
  normalizes the name, provisions or reuses the workspace via the persisted
  `.adlc/workspaces/<name>.json` handle, and runs the local setup contract
  on the remote. A remote `--dry-run` is refused before any provision/exec —
  it must not create a workspace just to preview it. ([#47], `ee19788`)
- **Remote `agent run`**: forwards the agent task plus the full local argv
  (`-a`, `--model`, `--format`, `--cwd`, `--timeout`,
  `--require-approval`), reconstructing argv from base64 entries so values
  with spaces, leading dashes, or newlines stay one argument. The stdin task
  form still works. ([#47], `ee19788`)
- **Remote `workflow run`**: forwards `--input` values (base64-encoded per
  key=value pair, decoded into a single argv element) with the workspace,
  provider, and resume path intact. ([#47], `ee19788`)

### Security

- **The provider surface keeps the workspace file location-free** (a
  `provider:` key is rejected), expands `${VAR}` references fail-fast
  naming the missing variable, refuses to silently provision a second
  workspace for one target, carries the hop guard across the transport
  boundary, and streams redacted remote output. ([#47], `ee19788`)

## [2.4.3] - 2026-10-25

### Fixed

- **The factory workflow's `execute` step runs the run's issue.** It ran a
  bare `/factory-mission`: the skill had no mission, asked for one and
  returned 0, and the step counted as completed with no code written. It now
  passes `--issue {{ inputs.issue_ref }}`. ([#59], `73317d4`)
- **`gate-completion` links the code MR.** Its link was `{{ inputs.mr_url }}`,
  which nothing set; it is now the `mr_url` the `execute` step reports
  (ADR-444 step output), with the input as the fallback. ([#59], `73317d4`)

## [2.4.2] - 2026-10-25

### Fixed

- **The factory workflow checks out the intent run branch itself.** A
  `run-branch` shell step runs before each intent stage (`run-branch` first,
  `run-branch-architecture` after `gate-product`, so a resumed or restored
  run is back on the branch), and the publish steps run `run-branch` before
  `open-mr`. An intent step that changed nothing used to leave the workspace
  on `main`, `open-mr` refused it, and the run failed before the gate.
  Missing helpers are skipped and reported as `skipped` in the step output.
  (ADR-431-amendment §1/§3a, [#57], `eadc411`, `e5e5454`)
- **A failed shell step's error includes the tail of its stderr**, so the
  reason reaches logs and notifiers, not only the step result. ([#57],
  `eadc411`)

### Security

- **Credentials are redacted from shell step output before it is stored.**
  stdout, stderr, step-output values and the error are masked before they
  enter the step result, so `state.json` (pushed to `refs/factory-runs/<run_id>`
  when a run parks) and the pod log/Slack hold no raw token. Masked: URL
  userinfo, `Authorization`/`PRIVATE-TOKEN`/`x-api-key` values (to the end of
  the line, keeping only a known scheme), GitLab/GitHub/Slack/`sk-` token
  formats, JWTs, and the values of secret-named env vars. ([#57], `497f97f`,
  `e5e5454`, `6919534`, `18847c6`, `e66464d`)

## [2.4.1] - 2026-10-25

> Supersedes the `2.4.0` version bump, which landed on `main` via [#53] but was
> never tagged or published to npm. This is the first release to carry the
> terminal UI layer.

### Added

- **Terminal UI layer** — zero-dependency terminal rendering with the specify
  visual language: panels, tables, grids, styled writers, colour-mode
  detection, and correct width handling for CJK/wide glyphs. ([#52], `c5fd5a5`)
- **Run context for agent steps** — agent steps receive a run context and may
  return structured output; `ADLC_STEP_OUTPUT` is now only set for path-safe
  run and step ids. (ADR-444, `9764c76`, `e0dbab5`)
- **The factory workflow publishes its intent MR** — shell steps get the run
  context, and `issue_ref` is declared and dispatched. ([#46], `96c2086`,
  `156c980`)

### Fixed

- **`workflow state advance` no longer crashes on its own validation paths.**
  Bad arguments produced `Error: Cannot access 'error' before initialization`
  instead of the usage hint, because a local `const error` shadowed the ui
  writer in the same block. Renamed to `errorFlag`; both validation branches
  now print their intended hint on stderr with exit 1. ([#54], `ae4a117`)
- **ANSI injection in the grid table branch**, plus three review findings.
  ([#52], `0144c98`)
- **Writer-shadowing and writer-sanitisation holes** found by the second
  review of the UI layer. ([#52], `46383b0`)

### Changed

- Removed the unreferenced `src/commands/skill.mjs`. ([#52], `84215f1`)

### Testing

- Workspace skill scripts are vendored so the E2E suite is hermetic, and E2E
  now checks the `.adlc` layout after agent-led workspace init. ([#50],
  `20b9f16`, `76e73c3`, `28f9e70`)
- Regression coverage for the shadowing defect: end-to-end tests for the
  usage hint and the `--status` branch (asserting exit code and stream, not
  just substrings), plus a scan of every command module for bindings named
  after a ui writer it also calls. The scan reads URLs rather than pathname
  strings so it also runs on Windows. ([#54], `6f6cb99`, `5580c07`)

[#50]: https://github.com/tikalk/adlc-cli/pull/50
[#52]: https://github.com/tikalk/adlc-cli/pull/52
[#53]: https://github.com/tikalk/adlc-cli/pull/53
[#54]: https://github.com/tikalk/adlc-cli/pull/54
[#46]: https://github.com/tikalk/adlc-cli/pull/46
[#47]: https://github.com/tikalk/adlc-cli/pull/47
[#57]: https://github.com/tikalk/adlc-cli/pull/57
[#59]: https://github.com/tikalk/adlc-cli/pull/59

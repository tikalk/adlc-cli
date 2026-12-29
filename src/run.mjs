// Headless task runner: spawns a coding agent CLI with a prompt, streams
// stdout lines, forwards signals to the child process group, propagates exit.
// Ported from agentic-container/packages/runtime/src/engine/agent-registry.ts
// and process.ts (invocation + spawn half; normalization lives in run-events.mjs).

import { createInterface } from "node:readline";
import { spawnCompat, isWindows } from "./utils/spawn.mjs";
import { getRunProfile } from "./registry.mjs";
import { stripSlackEnv } from "./utils/slack-env.mjs";
import { err, tint, combine } from "./ui/index.mjs";

export function buildRunCommand(agentKey, prompt, opts = {}) {
  const profile = getRunProfile(agentKey);
  return buildCommandFromProfile(profile, prompt, opts);
}

function buildCommandFromProfile(profile, prompt, { model, mode, reasoningEffort, contextSize, requireApproval, sessionId } = {}) {
  const args = [...profile.args];

  if (requireApproval?.length > 0) {
    const skipIdx = args.indexOf("--dangerously-skip-permissions");
    if (skipIdx !== -1) args.splice(skipIdx, 1);
  }

  if (model && profile.modelFlag) {
    args.push(profile.modelFlag, model);
  }

  // I1: per-step session, only for a profile that declares a sessionFlag
  // (none does today: opencode's --session cannot create a session, see
  // registry.mjs). Without one, a sessionId stays stdout-only.
  if (sessionId && profile.sessionFlag) {
    args.push(profile.sessionFlag, sessionId);
  }

  // Execution mode (plan vs build): translated per agent by the profile.
  // An agent with no modeFlag cannot honour the request — fail loudly rather
  // than silently running in the wrong mode.
  if (mode) {
    if (profile.modeFlag) {
      args.push(profile.modeFlag, mode);
    } else {
      throw new Error(`agent has no execution-mode flag; cannot set mode ${JSON.stringify(mode)}`);
    }
  }

  // Per-step dispatch settings (upstream #5248): fail loudly when the agent
  // profile does not declare the corresponding flag rather than dropping it.
  if (reasoningEffort) {
    if (profile.reasoningEffortFlag) {
      args.push(profile.reasoningEffortFlag, reasoningEffort);
    } else {
      throw new Error(`agent has no reasoning_effort flag; cannot set reasoning_effort ${JSON.stringify(reasoningEffort)}`);
    }
  }
  if (contextSize) {
    if (profile.contextSizeFlag) {
      args.push(profile.contextSizeFlag, contextSize);
    } else {
      throw new Error(`agent has no context_size flag; cannot set context_size ${JSON.stringify(contextSize)}`);
    }
  }

  if (profile.promptPosition === "arg") {
    args.push(prompt);
  }

  if (profile.permissionMode === "allowed-tools" && profile.allowedTools) {
    args.push("--allowedTools", profile.allowedTools.join(","));
  }

  // SECURITY: Do not pass credential env vars to the agent child (GL-364).
  // The agent runs untrusted code; credentials should be brokered by the
  // runtime, not inherited wholesale. Pass only standard shell vars and
  // ADLC-controlled configuration.
  const CREDENTIAL_PATTERNS = [
    /^GITLAB_TOKEN/i,
    /^GH_TOKEN/i,
    /^GITHUB_TOKEN/i,
    /^SLACK_BOT_TOKEN/i,
    /^SLACK_USER_TOKEN/i,
    /^LITELLM_API_KEY/i,
    /^AWS_ACCESS_KEY_ID/i,
    /^AWS_SECRET_ACCESS_KEY/i,
    /^AZURE_/i,
    /^GCP_/i,
    /^PRIVATE_KEY/i,
    /^SECRET/i,
    /^PASSWORD/i,
    /^TOKEN/i,
  ];
  // A provider model key is NOT stripped (PR #139 review, second round):
  // it is the credential the launched agent itself logs in with — claude-code
  // reads ANTHROPIC_API_KEY, goose/codex read OPENAI_API_KEY, gemini reads
  // GOOGLE_API_KEY — and a factory review may run on any of those profiles.
  // Stripping it only breaks the agent; it protects nothing, because the agent
  // has to hold the key to work. Real isolation is a broker handing out
  // short-lived, scoped credentials outside the agent's reach (follow-up
  // task), not an env filter.
  // The agent image's own configuration reads these (agentic-container:
  // docker/opencode.jsonc model provider {env:LITELLM_*}, glab/gh tracker
  // CLIs) — stripping them cuts the child off from the model and the
  // tracker (PR #139 review).
  const AGENT_ENV_KEEP = new Set([
    "LITELLM_BASE_URL",
    "LITELLM_API_KEY",
    "GITLAB_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
  ]);
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    env[key] = value;
  }
  if (profile.envVars) Object.assign(env, profile.envVars);
  // Strip AFTER the profile merge so neither the parent env nor a profile
  // can smuggle a token in — except the vars the agent config needs.
  for (const key of Object.keys(env)) {
    if (!AGENT_ENV_KEEP.has(key) && CREDENTIAL_PATTERNS.some((re) => re.test(key))) {
      delete env[key];
    }
  }
  stripSlackEnv(env);

  return { cmd: profile.binary, args, env };
}

export function runTask({ profile, prompt, model, mode, reasoningEffort, contextSize, requireApproval, sessionId, cwd, onLine, onStderr, env: extraEnv }) {
  const { cmd, args, env } = buildCommandFromProfile(profile, prompt, { model, mode, reasoningEffort, contextSize, requireApproval, sessionId });
  // Caller-supplied variables (e.g. the workflow run context, ADR-444).
  if (extraEnv) Object.assign(env, extraEnv);

  const childCwd = cwd ?? process.cwd();
  // Sync PWD with the spawn cwd — agents that resolve their project directory
  // from env.PWD (e.g. opencode) would otherwise land in the parent's cwd
  // (docker WORKDIR) instead of the requested workspace.
  env.PWD = childCwd;

  // Windows: agent binaries are .cmd/.bat npm shims (claude, gemini, ...) —
  // CreateProcess can't exec them directly (ENOENT); spawnCompat routes through
  // cmd.exe there. POSIX stays a direct exec.
  // detached is POSIX-only: it powers the kill(-pid) group signal below, but on
  // Windows shell:true + detached:true (DETACHED_PROCESS) drops the child's
  // stdout pipe — and negative-pid kills never worked there anyway.
  const child = spawnCompat(cmd, args, {
    cwd: childCwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: !isWindows,
  });

  let capturedSessionId = null;

  const promise = new Promise((resolve) => {
    let resolved = false;

    if (child.stdout) {
      const rl = createInterface({ input: child.stdout });
      // Serialize line processing so an async onLine (e.g. HITL prompt)
      // blocks subsequent lines — same pattern as the container's adapter.
      let lineQueue = Promise.resolve();
      rl.on("line", (line) => {
        // Capture session ID from opencode JSONL output (first event only).
        if (capturedSessionId === null && profile.outputFormat === "json") {
          try {
            const parsed = JSON.parse(line);
            if (parsed.sessionID && typeof parsed.sessionID === "string") {
              capturedSessionId = parsed.sessionID;
            }
          } catch {}
        }
        lineQueue = lineQueue
          .then(() => onLine(line))
          .catch((cause) => err(combine(tint("[run]", "gray"), ' ', tint("line error:", "red"), ' ', cause)));
      });
    }

    if (child.stderr) {
      child.stderr.on("data", (chunk) => {
        if (onStderr) onStderr(chunk);
        else process.stderr.write(chunk);
      });
    }

    child.on("error", (cause) => {
      if (resolved) return;
      resolved = true;
      err(combine(tint("[run]", "gray"), ' ', tint("spawn error:", "red"), ' ', cause.message));
      resolve({ code: 1, signal: null });
    });

    child.on("exit", (code, signal) => {
      if (resolved) return;
      resolved = true;
      resolve({ code, signal });
    });
  });

  const kill = (signal = "SIGTERM") => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // process group may not exist
    }
    setTimeout(() => {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    }, 5000).unref();
  };

  const onTerm = () => kill("SIGTERM");
  const onInt = () => kill("SIGINT");
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);
  promise.then(() => {
    process.off("SIGTERM", onTerm);
    process.off("SIGINT", onInt);
  });

  return { promise, kill, pid: child.pid, getSessionId: () => capturedSessionId };
}

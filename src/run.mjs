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

function buildCommandFromProfile(profile, prompt, { model, mode, requireApproval, sessionId } = {}) {
  const args = [...profile.args];

  if (requireApproval?.length > 0) {
    const skipIdx = args.indexOf("--dangerously-skip-permissions");
    if (skipIdx !== -1) args.splice(skipIdx, 1);
  }

  if (model && profile.modelFlag) {
    args.push(profile.modelFlag, model);
  }

  // I1: opencode-only per-step session. The producer pre-creates a session id
  // per step and dumps it post-step; other agents have no session flag, so a
  // sessionId for them stays stdout-only (never fails the run).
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

  if (profile.promptPosition === "arg") {
    args.push(prompt);
  }

  if (profile.permissionMode === "allowed-tools" && profile.allowedTools) {
    args.push("--allowedTools", profile.allowedTools.join(","));
  }

  const env = { ...process.env };
  if (profile.envVars) Object.assign(env, profile.envVars);
  // Strip AFTER the profile merge so neither the parent env nor a profile
  // can smuggle a token in.
  stripSlackEnv(env);

  return { cmd: profile.binary, args, env };
}

export function runTask({ profile, prompt, model, mode, requireApproval, sessionId, cwd, onLine, env: extraEnv }) {
  const { cmd, args, env } = buildCommandFromProfile(profile, prompt, { model, mode, requireApproval, sessionId });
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
      child.stderr.on("data", (chunk) => process.stderr.write(chunk));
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

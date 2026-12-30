// Shell step — run a local shell command.
// Ported from upstream spec-kit step/shell/__init__.py @ adbd62a.

import { spawn } from "node:child_process";
import { join } from "node:path";
import { isWindows } from "../../utils/spawn.mjs";
import { StepBase, StepContext, StepResult, StepStatus, typeName } from "../base.mjs";
import { evaluateExpression } from "../expressions.mjs";
import { captureStepTranscript, prepareStepOutput, readStepOutput, runContextEnv } from "./agent.mjs";
import { redactSecrets } from "../redact.mjs";
import { stripSlackEnv } from "../../utils/slack-env.mjs";

// Re-exported for existing consumers/tests; the implementation lives in
// ../redact.mjs so the refs transport can redact without importing a step.
export { redactSecrets } from "../redact.mjs";

export class ShellStep extends StepBase {
  static typeKey = "shell";

  async execute(config, context) {
    const strictError = ShellStep.strictError(config);
    if (strictError !== null) {
      return new StepResult({
        status: StepStatus.FAILED,
        error: strictError,
        output: { exit_code: -1, stdout: "", stderr: "invalid strict mode" },
      });
    }
    const strict = config.strict === true;

    let runCmd = config.run ?? "";
    if (!strict && typeof runCmd === "string" && runCmd.includes("{{")) {
      // Leave run-expression errors to propagate so WorkflowEngine marks the
      // run failed and tags the error (adlc-cli X1/X2/X5 contract; upstream
      // #5181/#5624 only catch env expression errors).
      runCmd = evaluateExpression(runCmd, context);
    }
    runCmd = String(runCmd);

    const cwd = context.projectRoot || ".";
    const timeout = config.timeout ?? 300;
    const timeoutError = ShellStep.timeoutError(config);
    if (timeoutError !== null) {
      return new StepResult({
        status: StepStatus.FAILED,
        error: timeoutError,
        output: { exit_code: -1, stdout: "", stderr: "invalid timeout" },
      });
    }

    // `env:` — values the script needs from inputs or earlier steps, handed
    // over as environment variables. A templated value placed in `run` becomes
    // shell source (a quote in it ends the string, and the rest runs as a
    // command); a value placed here is only ever data: the script reads
    // "$NAME". Use it for anything an agent or a person wrote.
    const envError = ShellStep.envError(config);
    if (envError !== null) {
      return new StepResult({
        status: StepStatus.FAILED,
        error: envError,
        output: { exit_code: -1, stdout: "", stderr: "invalid env" },
      });
    }
    const stepEnv = {};
    for (const [name, raw] of Object.entries(config.env ?? {})) {
      let value = raw;
      if (typeof raw === "string" && raw.includes("{{")) {
        try {
          value = evaluateExpression(raw, context);
        } catch (exc) {
          return new StepResult({
            status: StepStatus.FAILED,
            error: `Shell step ${reprId(config)}: env ${JSON.stringify(name)}: ${redactSecrets(String(exc?.message ?? exc))}`,
            output: { exit_code: -1, stdout: "", stderr: "invalid environment expression" },
          });
        }
      }
      const text = envText(value);
      if (text.includes("\0")) {
        return new StepResult({
          status: StepStatus.FAILED,
          error: `Shell step ${reprId(config)}: env ${JSON.stringify(name)} must not contain NUL characters.`,
          output: { exit_code: -1, stdout: "", stderr: "invalid environment value" },
        });
      }
      stepEnv[name] = text;
    }

    // Run context + structured output (ADR-444 §5), as for agent steps. A file
    // from an earlier attempt is removed first so a retry never surfaces it.
    // The run context wins over `env:` (ADLC_* names are refused there).
    const runEnv = runContextEnv(context, config);
    prepareStepOutput(runEnv.ADLC_STEP_OUTPUT);
    // 288: workflow shell steps never carry Slack vars either — same
    // strip as agent spawn (a shell step listing env must show none).
    const env = stripSlackEnv({ ...process.env, ...stepEnv, ...runEnv });
    if (context.workflowDir) {
      env.ADLC_WORKFLOW_DIR = context.workflowDir;
    } else {
      delete env.ADLC_WORKFLOW_DIR;
    }

    try {
      const proc = await execAsync(runCmd, { cwd, env, timeout: timeout * 1000 });
      // Redact before the streams enter the step result: it is saved to
      // state.json, which parkRun pushes to refs/factory-runs/<run_id> on the
      // remote, and its error reaches the pod log and Slack.
      if (proc.stdout != null) proc.stdout = redactSecrets(String(proc.stdout), env);
      if (proc.stderr != null) proc.stderr = redactSecrets(String(proc.stderr), env);
      if (proc.interrupted) {
        await emitStepTranscript(context, config, { stdout: proc.stdout ?? "" });
        return new StepResult({
          status: StepStatus.FAILED,
          error: "Shell command interrupted (SIGINT).",
          output: {
            exit_code: -1,
            stdout: proc.stdout ?? "",
            stderr: "interrupted",
            interrupted: true,
          },
        });
      }
      const err = proc.err;
      const rawStderr = proc.stderr ?? "";
      const errMsg = err ? redactSecrets(String(err.message), env) : "";
      const isMaxBuffer = err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      const isSignalKill = Boolean(err?.signal) && err?.code === null;
      const isSpawnError = Boolean(err) && !err.killed && !isMaxBuffer && !isSignalKill && typeof err.code !== "number";
      const appendErrMsg = isMaxBuffer || isSignalKill || isSpawnError;
      const exitCode = !err
        ? 0
        : isMaxBuffer || isSignalKill || isSpawnError
          ? -1
          : err.code;
      const stderr = appendErrMsg
        ? (rawStderr ? `${rawStderr}${rawStderr.endsWith("\n") ? "" : "\n"}${errMsg}` : errMsg)
        : rawStderr;
      const output = {
        exit_code: exitCode,
        stdout: proc.stdout ?? "",
        stderr,
      };
      if (err && err.killed) {
        await emitStepTranscript(context, config, { stdout: output.stdout });
        return new StepResult({
          status: StepStatus.FAILED,
          error: `Shell command timed out after ${timeout} seconds.`,
          output: { exit_code: -1, stdout: output.stdout, stderr: "timeout" },
        });
      }
      if (err) {
        await emitStepTranscript(context, config, { stdout: output.stdout });
        const error = appendErrMsg
          ? `Shell command failed: ${errMsg}.${stderrTail(rawStderr, env)}`
          : `Shell command exited with code ${output.exit_code}.${stderrTail(output.stderr, env)}`;
        return new StepResult({
          status: StepStatus.FAILED,
          error,
          output,
        });
      }
      if (config.output_format === "json") {
        // Opt-in structured output: expose parsed stdout under output.data.
        // A parse failure fails the step — declaring output_format: json is a contract.
        try {
          output.data = JSON.parse(proc.stdout);
        } catch (exc) {
          return new StepResult({
            status: StepStatus.FAILED,
            error: `Shell step ${reprId(config)} declared output_format: json but stdout is not valid JSON: ${exc.message}`,
            output,
          });
        }
      }
      // Never overwrite what the step itself reports (exit_code, stdout, data…).
      for (const [key, value] of Object.entries(readStepOutput(runEnv.ADLC_STEP_OUTPUT, reprId(config)))) {
        if (!(key in output)) output[key] = redactSecrets(value, env);
      }
      await emitStepTranscript(context, config, { stdout: output.stdout });
      return new StepResult({ status: StepStatus.COMPLETED, output });
    } catch (err) {
      await emitStepTranscript(context, config, { stdout: "" });
      return new StepResult({
        status: StepStatus.FAILED,
        error: `Shell command failed: ${redactSecrets(String(err.message), env)}`,
        output: { exit_code: -1, stdout: "", stderr: redactSecrets(String(err.message), env) },
      });
    }
  }

  static timeoutError(config) {
    if (!("timeout" in config)) return null;
    const timeout = config.timeout;
    const invalid =
      typeof timeout === "boolean" ||
      typeof timeout !== "number" ||
      !Number.isFinite(timeout) ||
      timeout <= 0;
    if (invalid) {
      return `Shell step ${reprId(config)}: 'timeout' must be a positive number of seconds, got ${JSON.stringify(timeout)}.`;
    }
    return null;
  }

  // `env` must be a mapping of plain variable names to scalars. ADLC_* names
  // belong to the run context the engine sets (ADLC_RUN_ID, ADLC_STEP_OUTPUT,
  // ADLC_ISSUE_REF, …) and cannot be overridden from a workflow file.
  static envError(config) {
    if (!("env" in config) || config.env === null || config.env === undefined) return null;
    const env = config.env;
    if (typeof env !== "object" || Array.isArray(env)) {
      return `Shell step ${reprId(config)}: 'env' must be a mapping of variable names to values, got ${typeName(env)}.`;
    }
    for (const [name, value] of Object.entries(env)) {
      if (!ENV_NAME.test(name)) {
        return `Shell step ${reprId(config)}: 'env' name ${JSON.stringify(name)} must match ${ENV_NAME.source}.`;
      }
      if (/^ADLC_/i.test(name)) {
        return `Shell step ${reprId(config)}: 'env' name ${JSON.stringify(name)} is reserved (ADLC_* is set by the engine).`;
      }
      if (value !== null && !["string", "number", "boolean"].includes(typeof value)) {
        return `Shell step ${reprId(config)}: 'env' value of ${JSON.stringify(name)} must be a string, number or boolean, got ${typeName(value)}.`;
      }
    }
    return null;
  }

  // Opt-in strict shell mode (upstream #5181): reject expression interpolation
  // inside `run:` so dynamic data can only enter through `env:`.
  static strictError(config) {
    if (!("strict" in config)) return null;
    if (typeof config.strict !== "boolean") {
      return `Shell step ${reprId(config)}: 'strict' must be a boolean, got ${typeName(config.strict)}.`;
    }
    if (!config.strict) return null;
    if (!("run" in config) || typeof config.run !== "string") {
      return `Shell step ${reprId(config)}: 'run' must be a string in strict mode.`;
    }
    if (config.run.includes("{{")) {
      return `Shell step ${reprId(config)}: strict mode forbids expressions in 'run'; bind dynamic values through 'env' instead.`;
    }
    return null;
  }

  validate(config) {
    const errors = super.validate(config);
    const strictError = ShellStep.strictError(config);
    if (strictError !== null) errors.push(strictError);
    const envError = ShellStep.envError(config);
    if (envError !== null) errors.push(envError);
    if (config.strict !== true) {
      if (!("run" in config)) {
        errors.push(`Shell step ${reprId(config)} is missing 'run' field.`);
      } else if (typeof config.run !== "string") {
        errors.push(`Shell step ${reprId(config)}: 'run' must be a string, got ${typeName(config.run)}.`);
      }
    }
    const outputFormat = config.output_format;
    if (outputFormat !== null && outputFormat !== undefined && outputFormat !== "json") {
      errors.push(`Shell step ${reprId(config)}: 'output_format' must be 'json' when present, got ${JSON.stringify(outputFormat)}.`);
    }
    const timeoutError = ShellStep.timeoutError(config);
    if (timeoutError !== null) errors.push(timeoutError);
    return errors;
  }
}

function reprId(config) {
  return `'${config.id ?? "?"}'`;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// An evaluated `env:` value as the text a process environment can hold. A
// missing value (an earlier step that reported nothing) is the empty string.
function envText(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

// The last stderr lines of a failed step, for its error message (what logs
// and notifiers such as Slack show). Redacted again here so the error is safe
// even for a caller passing raw text.
const STDERR_TAIL_CHARS = 500;
function stderrTail(stderr, env = process.env) {
  const text = redactSecrets(String(stderr ?? ""), env).trim();
  if (!text) return "";
  const tail = text.length > STDERR_TAIL_CHARS ? `…${text.slice(-STDERR_TAIL_CHARS)}` : text;
  return ` stderr: ${tail}`;
}

const MAX_SHELL_BUFFER = 10 * 1024 * 1024;

function killChildTree(child) {
  if (!isWindows && Number.isInteger(child.pid) && child.pid > 0) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // Group may already be gone — fall through to direct kill.
    }
  }
  try { child.kill("SIGKILL"); } catch {}
}

function execAsync(cmd, opts) {
  return new Promise((resolveP) => {
    let interrupted = false;
    let timedOut = false;
    let overflowed = false;
    let settled = false;
    let timer = null;
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;

    const child = spawn(cmd, {
      cwd: opts.cwd,
      env: opts.env,
      shell: true,
      detached: !isWindows,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      process.off("SIGINT", onInt);
      resolveP({
        err,
        stdout: Buffer.concat(outChunks).toString("utf-8"),
        stderr: Buffer.concat(errChunks).toString("utf-8"),
        interrupted,
      });
    };

    const onInt = () => {
      interrupted = true;
      killChildTree(child);
    };
    process.on("SIGINT", onInt);

    if (Number.isFinite(opts.timeout) && opts.timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killChildTree(child);
      }, opts.timeout);
      if (timer.unref) timer.unref();
    }

    child.stdout?.on("data", (chunk) => {
      if (overflowed) return;
      outBytes += chunk.byteLength;
      if (outBytes > MAX_SHELL_BUFFER) {
        overflowed = true;
        killChildTree(child);
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      if (overflowed) return;
      errBytes += chunk.byteLength;
      if (errBytes > MAX_SHELL_BUFFER) {
        overflowed = true;
        killChildTree(child);
        return;
      }
      errChunks.push(chunk);
    });

    child.on("error", (err) => finish(err));
    child.on("close", (code, signal) => {
      if (overflowed) {
        const err = new Error(`stdout/stderr maxBuffer (${MAX_SHELL_BUFFER} bytes) exceeded`);
        err.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        finish(err);
        return;
      }
      if (timedOut) {
        const err = new Error(`Command timed out`);
        err.killed = true;
        err.signal = signal ?? "SIGKILL";
        finish(err);
        return;
      }
      if (code === 0 && !signal) {
        finish(null);
        return;
      }
      const err = new Error(`Command failed with ${code !== null ? `exit code ${code}` : `signal ${signal}`}`);
      err.code = code ?? null;
      err.signal = signal;
      finish(err);
    });
  });
}

// Post-step transcript capture (ADR-548, fail-soft): shell steps write
// steps/<step>.stdout.log too. Never throws, never changes the result.
async function emitStepTranscript(context, config, output) {
  try {
    const stepId = typeof config.id === "string" ? config.id : null;
    const runId = typeof context.runId === "string" ? context.runId : null;
    if (!stepId || !runId || !context.projectRoot) return;
    await captureStepTranscript({
      projectRoot: context.projectRoot,
      runId,
      stepId,
      stdout: output?.stdout ?? "",
      sessionId: null,
    });
  } catch {}
}

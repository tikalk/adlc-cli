// Run child processes inside the project's devcontainer.
//
// After `devcontainer up`, activateDevcontainer() replaces the spawning
// functions of node:child_process for this process. Every module that imported
// them is updated too (syncBuiltinESMExports), so no call site changes. The
// patch ends with the process: each later adlc-cli command activates it again.
//
// Stays on the host: adlc-cli's own git (host credentials, temp dirs outside
// the mount), the container tools, and any call whose cwd is outside the
// project. Git run by an agent or a script is inside like everything else.

import cp from "node:child_process";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveDevcontainerConfig } from "./devcontainer.mjs";

const { spawn, spawnSync, exec, execSync, execFile, execFileSync } = cp;
const ORIGINAL = { spawn, spawnSync, exec, execSync, execFile, execFileSync };

const HOST_COMMANDS = new Set(["git", "docker", "devcontainer", "coder"]);

// Values that describe the host and would be wrong inside.
const HOST_ENV =
  /^(PATH|HOME|PWD|OLDPWD|SHELL|USER|LOGNAME|HOSTNAME|TMPDIR|TMP|TEMP|SHLVL|IFS|PPID|UID|EUID|SHELLOPTS|BASHOPTS|_|XDG_.*|DOCKER_.*)$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// $0 is "devcontainer", so a missing command reads "devcontainer: opencode: not
// found". The wrapper writes its pid and then looks for the reaper's stop file;
// the reaper does the reverse, so a cancelled call cannot slip between them.
// `devcontainer exec` makes this shell a session leader, so $$ is the group id.
const WRAPPER = [
  'f=$1; d=$2; shift 2',
  'echo $$ > "$f.pid"',
  'if [ -e "$f.stop" ]; then rm -f "$f.pid"; exit 143; fi',
  'cd "$d" || { rm -f "$f.pid"; exit 126; }',
  "export PWD",
  '"$@"; s=$?',
  'rm -f "$f.pid"',
  "exit $s",
].join("\n");

// Killing the `devcontainer exec` client leaves the command running inside.
const REAPER = [
  ': > "$1.stop"',
  'p=$(cat "$1.pid" 2>/dev/null)',
  '[ -n "$p" ] || { sleep 10; rm -f "$1.stop"; exit 0; }',
  'kill -TERM "-$p" 2>/dev/null',
  "sleep 2",
  'kill -KILL "-$p" 2>/dev/null',
  'rm -f "$1.pid" "$1.stop"',
].join("\n");

const PROBE = [
  "w=$(pwd -P)",
  "if command -v git >/dev/null 2>&1; then",
  '  for p in "$1" "$w"; do',
  '    git config --global --get-all safe.directory 2>/dev/null | grep -qxF -- "$p" || git config --global --add safe.directory "$p"',
  "  done",
  "fi",
  `printf '\\036%s\\036%s\\036%s\\036' "$(id -u)" "$w" "$HOME"`,
].join("\n");

// Makes the host's project path valid inside, so absolute paths in arguments,
// env values and prompts need no translation.
const LINK = [
  'h=$1; w=$2; [ "$h" = "$w" ] && exit 0',
  'if [ -d "$h" ] && [ "$(cd "$h" && pwd -P)" = "$w" ]; then exit 0; fi',
  '[ -d "$h" ] && [ ! -L "$h" ] && rmdir "$h" 2>/dev/null',
  'if [ -e "$h" ] || [ -L "$h" ]; then exit 3; fi',
  'mkdir -p "$(dirname "$h")" && ln -s "$w" "$h"',
].join("\n");

let active = null;

/** HOME inside the active devcontainer, or null when commands run on the host. */
export function devcontainerHome() {
  return active?.home ?? null;
}

/** True when this project's commands should run in a devcontainer. */
export function devcontainerWanted(projectRoot, env = process.env) {
  if (env.ADLC_IN_DEVCONTAINER || env.ADLC_DEVCONTAINER === "off") return false;
  return resolveDevcontainerConfig(projectRoot) !== null;
}

/**
 * Route this process's child processes into the running devcontainer.
 * Returns { ok: true } or { ok: false, error }; on failure nothing is patched.
 */
export function activateDevcontainer({ projectRoot }) {
  if (active) return { ok: true };
  const root = resolve(projectRoot);
  if (process.platform === "win32") {
    return fail("running commands in the devcontainer is not supported on Windows hosts");
  }

  const ps = run("docker", ["ps", "-q", "--filter", `label=devcontainer.local_folder=${root}`]);
  if (ps.error || ps.status !== 0) return fail(`cannot query docker for the devcontainer: ${reason(ps)}`);
  const containerId = ps.stdout.trim().split("\n")[0];
  if (!containerId) return fail("the project's devcontainer is not running");

  const probe = run("devcontainer", ["exec", "--workspace-folder", root, "sh", "-c", PROBE, "devcontainer", root]);
  const found = /\x1e(\d+)\x1e([^\x1e]+)\x1e([^\x1e]*)\x1e/.exec(probe.stdout ?? "");
  if (probe.error || probe.status !== 0 || !found) return fail(`devcontainer exec failed: ${reason(probe)}`);
  const [, uid, workspace, home] = found;

  const link = run("docker", ["exec", "-u", "0", containerId, "sh", "-c", LINK, "devcontainer", root, workspace]);
  if (link.status === 3) {
    return fail(
      `${root} already exists in the devcontainer and is not the project; ` +
        `set "workspaceFolder" to "${root}" (with a matching "workspaceMount") in devcontainer.json`,
    );
  }
  if (link.error || link.status !== 0) return fail(`cannot link ${root} in the devcontainer: ${reason(link)}`);

  active = { root, containerId, uid, home };
  patch();
  return { ok: true };
}

/** Names from `commands` that the active devcontainer does not provide. */
export function missingInDevcontainer(commands) {
  const script = 'for c in "$@"; do command -v "$c" >/dev/null 2>&1 || echo "$c"; done';
  const r = cp.spawnSync("sh", ["-c", script, "sh", ...commands], { cwd: active.root, encoding: "utf-8" });
  if (r.error || r.status !== 0) throw new Error(`cannot check the devcontainer's tools: ${reason(r)}`);
  return r.stdout.split("\n").filter(Boolean);
}

/** Restore node:child_process (tests). */
export function deactivateDevcontainer() {
  Object.assign(cp, ORIGINAL);
  syncBuiltinESMExports();
  active = null;
}

// ── patch ────────────────────────────────────────────────────────────────

function patch() {
  cp.spawn = (file, a, b) => {
    const { args, options } = split(a, b);
    if (onHost(file, options)) return ORIGINAL.spawn(file, args, options);
    const call = route(file, args, options);
    return watch(ORIGINAL.spawn("devcontainer", call.args, call.options), call);
  };
  cp.spawnSync = (file, a, b) => {
    const { args, options } = split(a, b);
    if (onHost(file, options)) return ORIGINAL.spawnSync(file, args, options);
    const call = route(file, args, options);
    const result = ORIGINAL.spawnSync("devcontainer", call.args, call.options);
    if (result.status !== 0) reap(call);
    clean(result.error, call);
    return result;
  };
  cp.execFile = (file, ...rest) => {
    const callback = typeof rest.at(-1) === "function" ? rest.pop() : undefined;
    const { args, options } = split(...rest);
    if (onHost(file, options)) return ORIGINAL.execFile(file, args, options, callback);
    const call = route(file, args, options);
    const done = callback && ((error, ...output) => callback(clean(error, call), ...output));
    return watch(ORIGINAL.execFile("devcontainer", call.args, call.options, done), call);
  };
  cp.execFileSync = (file, a, b) => {
    const { args, options } = split(a, b);
    if (onHost(file, options)) return ORIGINAL.execFileSync(file, args, options);
    const call = route(file, args, options);
    try {
      return ORIGINAL.execFileSync("devcontainer", call.args, call.options);
    } catch (error) {
      reap(call);
      throw clean(error, call);
    }
  };
  // Node's own exec() calls the patched execFile, so both forms go through it.
  cp.exec = (command, a, b) => {
    const options = typeof a === "function" ? {} : { ...a };
    const { shell, ...rest } = options;
    return cp.execFile(shellOf(shell), ["-c", command], rest, typeof a === "function" ? a : b);
  };
  cp.execSync = (command, options = {}) => {
    const { shell, ...rest } = options;
    return cp.execFileSync(shellOf(shell), ["-c", command], rest);
  };
  // promisify() resolves these two with { stdout, stderr }.
  for (const name of ["exec", "execFile"]) {
    const fn = cp[name];
    fn[promisify.custom] = (...args) =>
      new Promise((done, failed) => {
        fn(...args, (error, stdout, stderr) =>
          error ? failed(Object.assign(error, { stdout, stderr })) : done({ stdout, stderr }));
      });
  }
  syncBuiltinESMExports();
}

function split(a, b) {
  return Array.isArray(a) ? { args: a, options: b ?? {} } : { args: [], options: a ?? b ?? {} };
}

function shellOf(shell) {
  return typeof shell === "string" ? shell : "/bin/sh";
}

function cwdOf(options) {
  const cwd = options.cwd ?? process.cwd();
  return resolve(cwd instanceof URL ? fileURLToPath(cwd) : cwd);
}

function onHost(file, options) {
  if (HOST_COMMANDS.has(basename(String(file)))) return true;
  const rel = relative(active.root, cwdOf(options));
  return rel === ".." || rel.startsWith("../") || isAbsolute(rel);
}

function route(file, args, options) {
  const { cwd, env, shell, argv0, uid, gid, ...rest } = options;
  const command = shell ? [shellOf(shell), "-c", [file, ...args].join(" ")] : [file, ...args];
  const id = `/tmp/adlc-exec-${randomUUID()}`;
  return {
    id,
    file: String(file),
    given: args.map(String),
    args: [
      "exec", "--workspace-folder", active.root, ...remoteEnv(env ?? process.env),
      "sh", "-c", WRAPPER, "devcontainer", id, cwdOf(options), ...command.map(String),
    ],
    // The client runs on the host with the host's own environment.
    options: { ...rest, cwd: active.root, env: process.env },
  };
}

// The command gets every variable it was given, tokens included, exactly as
// when it ran on the host and inherited them.
// TODO: revisit. (1) Forward only what a command needs. (2) Unlike inheritance,
// these arguments show the values in process listings while the command runs.
function remoteEnv(env) {
  const args = ["--remote-env", "ADLC_IN_DEVCONTAINER=1"];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || !ENV_NAME.test(name) || HOST_ENV.test(name)) continue;
    args.push("--remote-env", `${name}=${value}`);
  }
  return args;
}

// Node quotes the command line in its errors, and ours carries the environment:
// report the caller's own command instead.
function clean(error, call) {
  if (!error) return error;
  const ours = ["devcontainer", ...call.args].join(" ");
  const theirs = [call.file, ...call.given].join(" ");
  for (const key of ["message", "stack", "cmd"]) {
    if (typeof error[key] === "string") error[key] = error[key].split(ours).join(theirs);
  }
  if (error.spawnargs) error.spawnargs = call.given;
  return error;
}

function watch(child, call) {
  child.once("exit", (code) => {
    if (code !== 0) reap(call);
  });
  child.once("error", (error) => {
    clean(error, call);
    reap(call);
  });
  return child;
}

// After any unsuccessful end: a no-op when the command itself finished.
// `-d` returns at once and outlives this process.
function reap({ id }) {
  run("docker", ["exec", "-d", "-u", active.uid, active.containerId, "sh", "-c", REAPER, "sh", id]);
}

function run(file, args, options = {}) {
  return ORIGINAL.spawnSync(file, args, { encoding: "utf-8", ...options });
}

function reason(result) {
  if (result.error) return result.error.code === "ENOENT" ? `${result.error.path} not found on PATH` : result.error.message;
  return String(result.stderr || result.stdout || "").trim().split("\n").at(-1) || `exit code ${result.status}`;
}

function fail(error) {
  return { ok: false, error };
}

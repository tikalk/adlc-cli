// Child processes run inside the devcontainer after `devcontainer up`.
// The stubs run "container" commands locally. Like the real client, the
// devcontainer stub leaves its command running when it is killed.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { exec, execFile, execFileSync, execSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  activateDevcontainer, deactivateDevcontainer, devcontainerHome, devcontainerWanted, missingInDevcontainer,
} from "../src/utils/devcontainer-exec.mjs";
import { spawnCompat } from "../src/utils/spawn.mjs";

const BIN = fileURLToPath(new URL("../bin/adlc-cli.mjs", import.meta.url));
const POSIX = { skip: process.platform === "win32" && "POSIX only" };
const SECRET = "s3cr3t-'quoted'-value";
const saved = { PATH: process.env.PATH, HOME: process.env.HOME, cwd: process.cwd() };
let base, root, stubs, log;

const DEVCONTAINER = `#!${process.execPath}
const cp = require("node:child_process"), fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(["devcontainer", ...args]) + "\\n");
if (args[0] === "up") process.exit(0);
const env = { PATH: process.env.STUB_PATH || process.env.PATH, HOME: process.env.HOME, INSIDE: "1" };
let i = 3;
for (; args[i] === "--remote-env"; i += 2) env[args[i + 1].split("=", 1)[0]] = args[i + 1].slice(args[i + 1].indexOf("=") + 1);
const c = cp.spawn(args[i], args.slice(i + 1), { cwd: args[2], env, stdio: ["inherit", "pipe", "pipe"], detached: true });
c.stdout.pipe(process.stdout);
c.stderr.pipe(process.stderr);
c.on("close", (code, sig) => { process.exitCode = sig ? 137 : code; });
`;
const DOCKER = `#!${process.execPath}
const cp = require("node:child_process"), fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(["docker", ...args]) + "\\n");
if (args[0] === "ps") { if (!process.env.STUB_DOWN) console.log("cid"); process.exit(0); }
const cmd = args.slice(args.indexOf("cid") + 1);
if (args.includes("-d")) { cp.spawn(cmd[0], cmd.slice(1), { stdio: "ignore", detached: true }).unref(); process.exit(0); }
process.exit(cp.spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit" }).status);
`;

const calls = () => (existsSync(log) ? readFileSync(log, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const routed = (word) => calls().filter((c) => c[0] === "devcontainer" && c.some((a) => a.includes(word)));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (cond, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) { if (cond()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
};
const script = (dir, name, text) => { writeFileSync(join(dir, name), text); chmodSync(join(dir, name), 0o755); };
const cli = (args, env = {}) =>
  spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: "utf-8", env: { ...process.env, ...env } });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "adlc-dcx-")));
  root = join(base, "project");
  stubs = join(base, "stubs");
  log = join(base, "calls.log");
  for (const d of [join(root, ".devcontainer"), join(root, ".adlc"), join(root, "sub"), stubs, join(base, "home")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(root, ".devcontainer", "devcontainer.json"), '{ "image": "x" }');
  if (process.platform !== "win32") {
    script(stubs, "devcontainer", DEVCONTAINER);
    script(stubs, "docker", DOCKER);
  }
  process.env.PATH = `${stubs}${delimiter}${saved.PATH}`;
  process.env.HOME = join(base, "home");
  process.env.STUB_LOG = log;
  process.chdir(root);
});

afterEach(() => {
  deactivateDevcontainer();
  process.chdir(saved.cwd);
  process.env.PATH = saved.PATH;
  process.env.HOME = saved.HOME;
  delete process.env.STUB_LOG;
  rmSync(base, { recursive: true, force: true });
});

test("all six functions are redirected, also in modules loaded before activation", POSIX, async () => {
  assert.deepEqual(activateDevcontainer({ projectRoot: root }), { ok: true });
  assert.equal(devcontainerHome(), join(base, "home"));
  const say = ["-c", 'printf %s "$INSIDE$ADLC_IN_DEVCONTAINER"'];
  const line = `printf %s "$INSIDE$ADLC_IN_DEVCONTAINER"`;
  const collect = (child) => new Promise((done) => {
    let text = "";
    child.stdout.on("data", (d) => { text += d; });
    child.on("close", () => done(text));
  });
  assert.equal(spawnSync("sh", say, { encoding: "utf-8" }).stdout, "11");
  assert.equal(execFileSync("sh", say, { encoding: "utf-8" }), "11");
  assert.equal(execSync(line, { encoding: "utf-8" }), "11");
  assert.equal(await collect(spawn("sh", say)), "11");
  assert.equal(await collect(spawnCompat("sh", say, {})), "11");
  assert.equal(await collect(spawn(line, { shell: true })), "11");
  assert.equal((await promisify(exec)(line)).stdout, "11");
  assert.equal((await promisify(execFile)("sh", say)).stdout, "11");
});

test("git and calls outside the project stay on the host", POSIX, () => {
  activateDevcontainer({ projectRoot: root });
  const before = calls().length;
  spawnSync("git", ["--version"]);
  assert.equal(spawnSync("sh", ["-c", "printf %s \"$INSIDE\""], { cwd: base, encoding: "utf-8" }).stdout, "");
  assert.equal(calls().length, before);
});

test("cwd, arguments, stdin, both streams and the exit code pass through", POSIX, () => {
  activateDevcontainer({ projectRoot: root });
  const r = spawnSync("sh", ["-c", 'pwd; cat; printf "[%s]" "$@"; echo bad >&2; exit 42', "x", "a b", "--help", "$HOME", "q\"'z", "l1\nl2", ""], {
    cwd: join(root, "sub"), input: "from-stdin\n", encoding: "utf-8",
  });
  assert.equal(r.status, 42);
  assert.equal(r.stdout, `${join(root, "sub")}\nfrom-stdin\n[a b][--help][$HOME][q"'z][l1\nl2][]`);
  assert.equal(r.stderr, "bad\n");
});

test("env is forwarded without host-only names", POSIX, () => {
  activateDevcontainer({ projectRoot: root });
  const env = { ...process.env, API_TOKEN: SECRET, MULTI: "a\nb", EMPTY: "", HOME: "/host/home", "BAD-NAME": "x" };
  const r = spawnSync("sh", ["-c", 'printf "%s|%s|%s|%s" "$API_TOKEN" "$MULTI" "${EMPTY-unset}" "$HOME"'], { env, encoding: "utf-8" });
  assert.equal(r.stdout, `${SECRET}|a\nb||${join(base, "home")}`);
  const id = routed("API_TOKEN")[0].find((a) => a.startsWith("/tmp/adlc-exec-"));
  assert.deepEqual(readdirSync("/tmp").filter((f) => `/tmp/${f}`.startsWith(id)), [], "no file left");
});

test("errors name the caller's command and never carry forwarded values", POSIX, async () => {
  activateDevcontainer({ projectRoot: root });
  const { inspect } = await import("node:util");
  const env = { ...process.env, API_TOKEN: SECRET };
  const errors = [
    await promisify(exec)("exit 3", { env }).catch((e) => e),
    await promisify(execFile)("sh", ["-c", "exit 3"], { env }).catch((e) => e),
    spawnSync("sh", ["-c", "sleep 9"], { env, timeout: 500 }).error,
  ];
  try { execFileSync("sh", ["-c", "exit 3"], { env }); } catch (e) { errors.push(e); }
  try { execSync("exit 3", { env }); } catch (e) { errors.push(e); }
  // A client that cannot start at all.
  rmSync(join(stubs, "devcontainer"));
  const path = process.env.PATH;
  process.env.PATH = stubs;
  errors.push(spawnSync("sh", ["-c", "true"], { env }).error);
  errors.push(await new Promise((done) => spawn("sh", ["-c", "true"], { env }).on("error", done)));
  process.env.PATH = path;
  assert.equal(errors.length, 7);
  for (const e of errors) {
    assert.ok(e instanceof Error);
    assert.doesNotMatch(inspect(e, { depth: 5, showHidden: true }), /s3cr3t/);
  }
  assert.match(errors[1].message, /Command failed: sh -c exit 3/);
});

test("a timeout or a kill also ends the command inside", POSIX, async () => {
  activateDevcontainer({ projectRoot: root });
  const pidFile = join(root, "pid");
  const r = spawnSync("sh", ["-c", `echo $$ > ${pidFile}; sleep 60`], { timeout: 1500 });
  assert.equal(r.error?.code, "ETIMEDOUT");
  const first = Number(readFileSync(pidFile, "utf-8"));
  assert.ok(await until(() => !alive(first)), "sync timeout reaped");

  rmSync(pidFile);
  const child = spawn("sh", ["-c", `trap '' TERM; echo $$ > ${pidFile}; while :; do sleep 1; done`], { stdio: "ignore", detached: true });
  assert.ok(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf-8").trim()));
  const second = Number(readFileSync(pidFile, "utf-8"));
  process.kill(-child.pid, "SIGKILL");
  assert.ok(await until(() => !alive(second)), "a command that ignores TERM is killed");
});

test("a missing command is named", POSIX, () => {
  activateDevcontainer({ projectRoot: root });
  const r = spawnSync("no-such-tool", [], { encoding: "utf-8" });
  assert.equal(r.status, 127);
  assert.match(r.stderr, /no-such-tool.*not found/);
  assert.deepEqual(missingInDevcontainer(["sh", "no-such-a", "no-such-b"]), ["no-such-a", "no-such-b"]);
});

test("not wanted: no declaration, opted out, or already inside", () => {
  assert.equal(devcontainerWanted(root, {}), true);
  assert.equal(devcontainerWanted(root, { ADLC_DEVCONTAINER: "off" }), false);
  assert.equal(devcontainerWanted(root, { ADLC_IN_DEVCONTAINER: "1" }), false);
  assert.equal(devcontainerWanted(base, {}), false);
});

test("setup lists every missing tool and stops before the skills step", POSIX, () => {
  writeFileSync(join(root, ".adlc", "workspace.yml"), 'schema_version: "1.0"\nname: t\nagent: opencode\nskills:\n  sources:\n    - some/source\n');
  const bare = join(base, "bare");
  mkdirSync(bare);
  for (const tool of ["sh", "grep", "id", "cat", "rm", "git"]) {
    // System paths only: a wrapper from the developer's PATH may need that PATH.
    const path = [`/bin/${tool}`, `/usr/bin/${tool}`].find((p) => existsSync(p));
    if (!path) continue;
    script(bare, tool, `#!/bin/sh\nexec ${path} "$@"\n`);
  }
  const r = cli(["workspace", "setup"], { STUB_PATH: bare });
  const text = r.stdout + r.stderr;
  assert.equal(r.status, 1, text);
  assert.match(text.replace(/\s+/g, " "), /does not provide: bash, npx, opencode/);
  assert.doesNotMatch(text, /skills\.sources/);
});

const WORKFLOW = `schema_version: "1.0"
workflow:
  id: dc
  name: dc
  version: "1.0.0"
inputs:
  verdict:
    type: string
    default: ""
steps:
  - id: ask
    type: prompt
    integration: opencode
    prompt: hello
  - id: first
    type: shell
    run: 'echo "first:$INSIDE" >> seen; printf "{\\"mark\\":\\"ok\\"}" > "$ADLC_STEP_OUTPUT"'
  - id: gate
    type: gate
    message: go?
    options: [approve, reject]
    verdict_input: verdict
  - id: checks
    type: shell
    run: 'echo "checks:$INSIDE" >> seen'
`;

test("workflow: the agent, the next step, and a step after resume all run inside", POSIX, () => {
  writeFileSync(join(root, "wf.yml"), WORKFLOW);
  script(stubs, "opencode", '#!/bin/sh\necho "agent:$INSIDE" >> seen\n');
  const first = cli(["workflow", "run", "wf.yml"]);
  assert.equal(first.status, 3, first.stdout + first.stderr);
  const runId = readdirSync(join(root, ".adlc", "workflows", "runs"))[0];
  const second = cli(["workflow", "resume", runId, "--input", "verdict=approve"]);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(readFileSync(join(root, "seen"), "utf-8"), "agent:1\nfirst:1\nchecks:1\n");
  const state = readFileSync(join(root, ".adlc", "workflows", "runs", runId, "state.json"), "utf-8");
  assert.match(state, /"mark":\s*"ok"/);
});

test("devcontainer not running: workflows refuse, other commands warn and use the host", POSIX, () => {
  writeFileSync(join(root, "wf.yml"), WORKFLOW);
  script(stubs, "opencode", '#!/bin/sh\necho "agent:$INSIDE" >> seen\n');
  const down = { STUB_DOWN: "1" };
  for (const args of [["workflow", "run", "wf.yml"], ["workflow", "resume", "x"]]) {
    const r = cli(args, down);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not running.*workspace setup/);
  }
  assert.equal(existsSync(join(root, "seen")), false);
  const agent = cli(["agent", "run", "-a", "opencode", "hi"], down);
  assert.match(agent.stderr, /Warning: .*not running; commands run on the host/);
  assert.equal(readFileSync(join(root, "seen"), "utf-8"), "agent:\n");
  const off = cli(["workflow", "run", "wf.yml"], { ...down, ADLC_DEVCONTAINER: "off" });
  assert.equal(off.status, 3, off.stdout + off.stderr);
});

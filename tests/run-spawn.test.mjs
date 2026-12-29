// buildRunCommand + runTask tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildRunCommand, runTask } from "../src/run.mjs";

// ── buildRunCommand (pure function) ──────────────────────────────────────

test("buildRunCommand: opencode basic", () => {
  const { cmd, args } = buildRunCommand("opencode", "do x");
  assert.equal(cmd, "opencode");
  assert.deepEqual(args, ["run", "--format", "json", "do x"]);
});

test("buildRunCommand: opencode with model", () => {
  const { args } = buildRunCommand("opencode", "x", { model: "m1" });
  const modelIdx = args.indexOf("-m");
  assert.notEqual(modelIdx, -1);
  assert.equal(args[modelIdx + 1], "m1");
  assert.equal(args[args.length - 1], "x"); // prompt is last
});

test("buildRunCommand: opencode requireApproval drops --dangerously-skip-permissions", () => {
  const { args } = buildRunCommand("opencode", "x", { requireApproval: ["Bash"] });
  assert.equal(args.indexOf("--dangerously-skip-permissions"), -1);
  assert.equal(args[args.length - 1], "x");
});

test("buildRunCommand: claude-code includes allowed-tools flag", () => {
  const { cmd, args } = buildRunCommand("claude-code", "fix bug");
  assert.equal(cmd, "claude");
  assert.ok(args.includes("--allowedTools"));
});

// ── runTask (spawn + exit code) ──────────────────────────────────────────

const fakeProfile = {
  binary: process.execPath,
  args: ["tests/fixtures/fake-agent.mjs"],
  promptPosition: "arg",
  outputFormat: "json",
  permissionMode: "auto",
  modelFlag: null,
};

test("runTask: spawns fake agent, captures exit code 7", async () => {
  const lines = [];
  const { promise } = runTask({
    profile: fakeProfile,
    prompt: "hello",
    onLine: (line) => lines.push(line),
  });
  const { code } = await promise;
  assert.equal(code, 7);
  assert.ok(lines.length >= 2);
  assert.ok(lines.some((l) => l.includes("hello from fake agent")), "has the text line");
});

// ── runTask: signal forwarding (POSIX only) ───────────────────────────────

test("runTask: SIGTERM forwarded to child, no orphan", { skip: process.platform === "win32" }, async () => {
  const pidFile = join(tmpdir(), `fake-sleeper-${Date.now()}.pid`);
  const sleeperProfile = {
    binary: process.execPath,
    args: ["tests/fixtures/fake-sleeper.mjs"],
    promptPosition: "arg",
    outputFormat: "json",
    permissionMode: "auto",
    modelFlag: null,
  };

  const { promise, kill } = runTask({
    profile: sleeperProfile,
    prompt: pidFile,
    onLine: () => {},
  });

  // Wait for pidfile
  const start = Date.now();
  while (!existsSync(pidFile) && Date.now() - start < 5000) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(existsSync(pidFile), "sleeper wrote pidfile");
  const childPid = parseInt(readFileSync(pidFile, "utf-8").trim(), 10);

  // Kill via the task's kill() — simulates signal forwarding
  kill("SIGTERM");

  // Wait for child to be reaped
  const reapStart = Date.now();
  while (Date.now() - reapStart < 10000) {
    try {
      process.kill(childPid, 0); // throws ESRCH when gone
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      break; // process gone — pass
    }
  }
  // Final assertion: process is gone
  assert.throws(() => process.kill(childPid, 0), /ESRCH/);

  try { rmSync(pidFile); } catch {}
  const { code } = await promise;
  assert.notEqual(code, 0, "killed child should have non-zero exit");
});

test("288: profile envVars cannot reintroduce Slack token", async () => {
  const seen = [];
  const smuggler = {
    binary: process.execPath,
    args: ["-e", "console.log('SLACK_BOT_TOKEN=' + process.env.SLACK_BOT_TOKEN);"],
    promptPosition: "none",
    envVars: { SLACK_BOT_TOKEN: "smuggled" },
  };
  const { promise } = runTask({ profile: smuggler, prompt: "x", onLine: (l) => seen.push(l) });
  await promise;
  const line = seen.find((l) => l.includes("SLACK_BOT_TOKEN="));
  assert.ok(line, "expected the env echo line");
  assert.ok(line.endsWith("SLACK_BOT_TOKEN=undefined"), "profile must not smuggle the token: " + line);
});

test("288: child env strips Slack vars even when parent has them", () => {
  process.env.SLACK_BOT_TOKEN = "xoxb-test-should-not-leak";
  process.env.SLACK_TEAM_ID = "T123";
  try {
    const { env } = buildRunCommand("opencode", "do x");
    assert.equal(env.SLACK_BOT_TOKEN, undefined);
    assert.equal(env.SLACK_TEAM_ID, undefined);
    assert.equal(env.SLACK_CHANNEL_IDS, undefined);
    assert.equal(env.SLACK_THREAD_TS, undefined);
    assert.equal(env.SLACK_THREAD_CHANNEL, undefined);
  } finally {
    delete process.env.SLACK_BOT_TOKEN;
    delete process.env.SLACK_TEAM_ID;
  }
});

test("GL-364: agent child keeps the env vars the image config reads, strips the rest", async () => {
  // agentic-container reads LITELLM_* (opencode.jsonc model provider) and
  // GITLAB_TOKEN/GH_TOKEN (glab/gh tracker CLIs) — stripping those broke
  // every factory agent step (PR #139 review). Other credentials still go.
  process.env.LITELLM_API_KEY = "llm-key-test";
  process.env.LITELLM_BASE_URL = "http://gateway:4000";
  process.env.GITLAB_TOKEN = "glpat-test";
  process.env.GH_TOKEN = "gh-token-test";
  process.env.AWS_SECRET_ACCESS_KEY = "aws-test";
  process.env.AZURE_STORAGE_KEY = "azure-test";
  try {
    const seen = [];
    const prober = {
      binary: process.execPath,
      args: ["-e", "console.log(JSON.stringify({llm:process.env.LITELLM_API_KEY,base:process.env.LITELLM_BASE_URL,gl:process.env.GITLAB_TOKEN,gh:process.env.GH_TOKEN,aws:process.env.AWS_SECRET_ACCESS_KEY,az:process.env.AZURE_STORAGE_KEY}))"],
      promptPosition: "none",
    };
    const { promise } = runTask({ profile: prober, prompt: "x", onLine: (l) => seen.push(l) });
    await promise;
    const line = seen.find((l) => l.startsWith('{"llm"'));
    assert.ok(line, "expected the env probe line");
    const got = JSON.parse(line);
    assert.equal(got.llm, "llm-key-test", "agent config reads LITELLM_API_KEY — must survive");
    assert.equal(got.base, "http://gateway:4000", "agent config reads LITELLM_BASE_URL — must survive");
    assert.equal(got.gl, "glpat-test", "tracker skills read GITLAB_TOKEN — must survive");
    assert.equal(got.gh, "gh-token-test", "gh CLI reads GH_TOKEN — must survive");
    assert.equal(got.aws, undefined, "AWS secret must not reach the child");
    assert.equal(got.az, undefined, "Azure secret must not reach the child");
  } finally {
    for (const k of ["LITELLM_API_KEY", "LITELLM_BASE_URL", "GITLAB_TOKEN", "GH_TOKEN", "AWS_SECRET_ACCESS_KEY", "AZURE_STORAGE_KEY"]) {
      delete process.env[k];
    }
  }
});

test("GL-364: a non-opencode agent keeps the model key it logs in with", async () => {
  // PR #139 review (second round): the keep list covered the factory's
  // opencode image only. claude-code reads ANTHROPIC_API_KEY, goose/codex
  // read OPENAI_API_KEY, gemini reads GOOGLE_API_KEY — stripping those
  // started the agent with no way to authenticate, which protects nothing:
  // the agent has to hold the key to work.
  process.env.ANTHROPIC_API_KEY = "anthropic-test";
  process.env.OPENAI_API_KEY = "openai-test";
  process.env.GOOGLE_API_KEY = "google-test";
  process.env.AWS_SECRET_ACCESS_KEY = "aws-test";
  try {
    const seen = [];
    const prober = {
      binary: process.execPath,
      args: ["-e", "console.log(JSON.stringify({anthropic:process.env.ANTHROPIC_API_KEY,openai:process.env.OPENAI_API_KEY,google:process.env.GOOGLE_API_KEY,aws:process.env.AWS_SECRET_ACCESS_KEY}))"],
      promptPosition: "none",
    };
    const { promise } = runTask({ profile: prober, prompt: "x", onLine: (l) => seen.push(l) });
    await promise;
    const line = seen.find((l) => l.startsWith('{"anthropic"'));
    assert.ok(line, "expected the env probe line");
    const got = JSON.parse(line);
    assert.equal(got.anthropic, "anthropic-test", "claude-code logs in with ANTHROPIC_API_KEY");
    assert.equal(got.openai, "openai-test", "goose/codex log in with OPENAI_API_KEY");
    assert.equal(got.google, "google-test", "gemini logs in with GOOGLE_API_KEY");
    assert.equal(got.aws, undefined, "unrelated cloud credentials are still stripped");
  } finally {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "AWS_SECRET_ACCESS_KEY"]) {
      delete process.env[k];
    }
  }
});

test("GL-364: the registry claude-code profile keeps its own model key", () => {
  process.env.ANTHROPIC_API_KEY = "anthropic-test";
  try {
    const { cmd, env } = buildRunCommand("claude-code", "x");
    assert.equal(cmd, "claude");
    assert.equal(env.ANTHROPIC_API_KEY, "anthropic-test");
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});

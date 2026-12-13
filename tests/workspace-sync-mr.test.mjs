// `adlc-cli workspace sync-mr` (adlc-workspace#297, DW onboarding ADR D7):
// maps an MR's project to a submodule through .gitmodules, populates it when
// startup did not, and checks out the MR's exact head detached — without
// staging or committing anything in the parent. Real git repos, local file
// remotes; the child's MR head is made by hand on `refs/merge-requests/<iid>/head`
// (the CLI fetches it by SHA, so any provider's ref works).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectPathOfUrl, urlMatchesProject } from "../src/commands/workspace-sync-mr.mjs";

const BIN = fileURLToPath(new URL("../bin/adlc-cli.mjs", import.meta.url));
const ENV = {
  ...process.env,
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "protocol.file.allow",
  GIT_CONFIG_VALUE_0: "always",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
};
const git = (cwd, ...a) => {
  const r = spawnSync("git", a, { cwd, env: ENV, encoding: "utf-8" });
  assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

// grp/child.git (main + an MR head at refs/merge-requests/7/head), grp/ws.git
// whose .gitmodules lists ../child.git, and a working clone of ws.
function fixture({ populate = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), "sync-mr-"));
  const grp = join(base, "grp");
  mkdirSync(grp);
  const seed = join(base, "seed");
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "a.txt"), "main\n");
  git(seed, "add", "."); git(seed, "commit", "-qm", "main");
  const mainSha = git(seed, "rev-parse", "HEAD");
  git(base, "clone", "-q", "--bare", seed, join(grp, "child.git"));
  git(seed, "checkout", "-q", "-b", "feat");
  writeFileSync(join(seed, "a.txt"), "mr change\n");
  git(seed, "commit", "-qam", "mr");
  const mrSha = git(seed, "rev-parse", "HEAD");
  git(seed, "push", "-q", join(grp, "child.git"), "feat:refs/merge-requests/7/head");

  const wsSeed = join(base, "wsseed");
  mkdirSync(wsSeed);
  git(wsSeed, "init", "-q", "-b", "main");
  git(wsSeed, "submodule", "add", "-q", "../grp/child.git", "child");
  writeFileSync(join(wsSeed, ".gitmodules"), '[submodule "child"]\n\tpath = child\n\turl = ../child.git\n');
  git(wsSeed, "add", "."); git(wsSeed, "commit", "-qm", "ws");
  git(base, "clone", "-q", "--bare", wsSeed, join(grp, "ws.git"));
  git(wsSeed, "checkout", "-q", "-b", "wsmr");
  writeFileSync(join(wsSeed, "REVIEW.md"), "the MR author's own policy\n");
  git(wsSeed, "add", "."); git(wsSeed, "commit", "-qm", "own mr");
  const wsMrSha = git(wsSeed, "rev-parse", "HEAD");
  git(wsSeed, "push", "-q", join(grp, "ws.git"), "wsmr:refs/merge-requests/3/head");
  const ws = join(base, "ws");
  git(base, "clone", "-q", join(grp, "ws.git"), ws);
  if (populate) git(ws, "submodule", "update", "--init", "--", "child");
  return { ws, mainSha, mrSha, wsMrSha };
}

const syncMr = (ws, ...args) =>
  spawnSync(process.execPath, [BIN, "workspace", "sync-mr", ...args], { cwd: ws, env: ENV, encoding: "utf-8" });

test("project path of every URL form", () => {
  for (const u of [
    "https://gitlab.example/g/sub/p.git",
    "git@gitlab.example:g/sub/p.git",
    "ssh://git@gitlab.example/g/sub/p.git",
    "https://gitlab.example/g/sub/p",
  ]) assert.equal(projectPathOfUrl(u), "g/sub/p", u);
  assert.equal(urlMatchesProject("https://h/g/p.git", "g/p"), true);
  assert.equal(urlMatchesProject("https://h/evil/g/p.git", "g/p"), false);
  assert.equal(urlMatchesProject("https://h/g/pp.git", "g/p"), false);
  assert.equal(urlMatchesProject("file:///tmp/x/g/p.git", "g/p"), true);
});

test("an unpopulated child is cloned and put on the MR head, nothing staged", () => {
  const { ws, mrSha } = fixture();
  const r = syncMr(ws, "grp/child!7", mrSha);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^path=child$/m);
  assert.match(r.stdout, new RegExp(`^head=${mrSha}$`, "m"));
  assert.equal(git(join(ws, "child"), "rev-parse", "HEAD"), mrSha);
  assert.equal(git(ws, "diff", "--cached", "--name-only"), "", "the pin is never staged");
});

test("a child that startup already populated at the recorded pointer is moved to the head", () => {
  const { ws, mainSha, mrSha } = fixture({ populate: true });
  assert.equal(git(join(ws, "child"), "rev-parse", "HEAD"), mainSha);
  const r = syncMr(ws, "grp/child!7", mrSha);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(git(join(ws, "child"), "rev-parse", "HEAD"), mrSha);
  assert.equal(git(ws, "diff", "--cached", "--name-only"), "");
});

test("a project .gitmodules does not list exits 3 and touches nothing", () => {
  const { ws, mrSha } = fixture();
  const r = syncMr(ws, "grp/other!7", mrSha);
  assert.equal(r.status, 3);
  assert.match(r.stdout + r.stderr, /not a submodule of this workspace: grp\/other!7/);
  assert.equal(existsSync(join(ws, "child", ".git")), false, "no clone for an unlisted project");
});

test("bad arguments exit 2", () => {
  const { ws, mrSha } = fixture();
  assert.equal(syncMr(ws, "grp/child", mrSha).status, 2);
  assert.equal(syncMr(ws, "grp/child!7", "abc").status, 2);
  assert.equal(syncMr(ws).status, 2);
});

const MISSING_SHA = "a".repeat(40);

test("a head the remote does not have exits 1", () => {
  const { ws } = fixture();
  const r = syncMr(ws, "grp/child!7", MISSING_SHA);
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /cannot fetch a{40}/);
});

test("a GitHub PR ref (owner/repo#n) syncs the child the same way", () => {
  const { ws, mrSha } = fixture();
  const r = syncMr(ws, "grp/child#7", mrSha);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`head=${mrSha}`));
  assert.equal(git(join(ws, "child"), "rev-parse", "HEAD"), mrSha);
});

// ── startup: `workspace setup` syncs the review pod's MR ─────────────────────
const WS_YML = `schema_version: "1.0"
name: "T"
version: "1.0.0"
agent: opencode
workspace:
  link: false
`;
const setup = (ws, extra) => {
  mkdirSync(join(ws, ".adlc"), { recursive: true });
  writeFileSync(join(ws, ".adlc", "workspace.yml"), WS_YML);
  return spawnSync(process.execPath, [BIN, "workspace", "setup", "-a", "opencode"], {
    cwd: ws, env: { ...ENV, ...extra }, encoding: "utf-8" });
};
const podEnv = (mrRef, sha) => ({
  WORKFLOW_INPUTS: JSON.stringify({ issue_ref: mrRef, run_id: "r", dispatch: "supervised" }),
  TASK_INSTRUCTION: `/factory-review --pr ${mrRef} --head ${sha}`,
});

test("setup in a review pod puts the child on the MR head", () => {
  const { ws, mrSha } = fixture();
  const r = setup(ws, podEnv("grp/child!7", mrSha));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(git(join(ws, "child"), "rev-parse", "HEAD"), mrSha);
  assert.equal(git(ws, "diff", "--cached", "--name-only"), "", "the pin is never staged");
});

test("setup leaves a project that is neither a submodule nor the workspace alone", () => {
  const { ws, mrSha } = fixture();
  const r = setup(ws, podEnv("grp/other!3", mrSha));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /nothing to sync/);
  assert.equal(existsSync(join(ws, "child", ".git")), false);
  assert.equal(existsSync(join(ws, ".adlc", "worktrees")), false);
});

test("setup puts the workspace's own MR head in an isolated worktree, root untouched", () => {
  const { ws, wsMrSha } = fixture();
  const baseHead = git(ws, "rev-parse", "HEAD");
  const r = setup(ws, podEnv("grp/ws!3", wsMrSha));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const wt = join(ws, ".adlc", "worktrees", `factory-review-${wsMrSha.slice(0, 7)}`);
  assert.equal(git(wt, "rev-parse", "HEAD"), wsMrSha);
  assert.equal(git(ws, "rev-parse", "HEAD"), baseHead, "the root stays on the base branch");
  assert.equal(existsSync(join(ws, "REVIEW.md")), false, "the MR's policy files never reach the root");
  assert.equal(existsSync(join(wt, "REVIEW.md")), true);
  assert.equal(existsSync(join(ws, "child", ".git")), false);
});

test("setup fails loudly when the own-MR worktree already exists, and leaves it alone", () => {
  const { ws, wsMrSha } = fixture();
  assert.equal(setup(ws, podEnv("grp/ws!3", wsMrSha)).status, 0);
  const wt = join(ws, ".adlc", "worktrees", `factory-review-${wsMrSha.slice(0, 7)}`);
  writeFileSync(join(wt, "scratch.txt"), "left by an earlier review\n");
  const again = setup(ws, podEnv("grp/ws!3", wsMrSha));
  assert.notEqual(again.status, 0, "a second review of the same head must not reuse the checkout");
  assert.match(again.stdout + again.stderr, /already exists.*empty commit/s);
  assert.equal(existsSync(join(wt, "scratch.txt")), true, "the existing worktree is left untouched");
});

test("setup ignores a mission pod's issue ref and a plain shell", () => {
  const { ws, mrSha } = fixture();
  for (const extra of [
    { WORKFLOW_INPUTS: JSON.stringify({ issue_ref: "grp/child#12" }), TASK_INSTRUCTION: `x --head ${mrSha}` },
    { WORKFLOW_INPUTS: JSON.stringify({ issue_ref: "grp/child#12" }), TASK_INSTRUCTION: `/factory-mission --issue grp/child#12 --head ${mrSha}` },
    { WORKFLOW_INPUTS: "", TASK_INSTRUCTION: "" },
  ]) {
    const r = setup(ws, extra);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /review MR/);
  }
  assert.equal(existsSync(join(ws, "child", ".git")), false);
});

test("setup fails when the child cannot be synced", () => {
  const { ws } = fixture();
  const r = setup(ws, podEnv("grp/child!7", MISSING_SHA));
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /cannot fetch a{40}/);
});

test("setup recognises a GitHub review pod (owner/repo#n) by its /factory-review instruction", () => {
  const { ws, mrSha } = fixture();
  const r = setup(ws, podEnv("grp/child#7", mrSha));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /review MR/);
  assert.equal(git(join(ws, "child"), "rev-parse", "HEAD"), mrSha);
});

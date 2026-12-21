// `adlc-cli workspace sync-mr` (adlc-workspace#297, DW onboarding ADR D7):
// maps an MR's project to a code repo through the `workspace.git` list of
// .adlc/workspace.yml (never .gitmodules), populates it when
// startup did not, and checks out the MR's exact head detached — without
// staging or committing anything in the parent. Real git repos, local file
// remotes; the child's MR head is made by hand on `refs/merge-requests/<iid>/head`
// (the CLI fetches it by SHA, so any provider's ref works).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectPathOfUrl, urlMatchesProject, resolveSubmoduleUrl } from "../src/commands/workspace-sync-mr.mjs";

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

// The workspace file the fixture commits: `entries` become `workspace.git`.
const wsYml = (entries) => `schema_version: "1.0"
name: "T"
version: "1.0.0"
agent: opencode
workspace:
  link: false
${entries.length ? "  git:\n" + entries.map((e) => `    - repo: ${e.repo}\n      path: ${e.path}\n`).join("") : ""}`;

// grp/child.git (main + an MR head at refs/merge-requests/7/head), grp/ws.git
// whose .adlc/workspace.yml lists child.git, and a working clone of ws.
//   submodule: child is also a submodule (adlc-workspace); false = a plain
//              clone, no .gitmodules (dw-workspace)
//   listed:    workspace.git lists child; false = only .gitmodules does
//   path:      the workspace.git path of the child entry
function fixture({ populate = false, submodule = true, listed = true, path = "child" } = {}) {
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
  if (submodule) {
    git(wsSeed, "submodule", "add", "-q", "../grp/child.git", "child");
    writeFileSync(join(wsSeed, ".gitmodules"), '[submodule "child"]\n\tpath = child\n\turl = ../child.git\n');
  }
  mkdirSync(join(wsSeed, ".adlc"));
  writeFileSync(join(wsSeed, ".adlc", "workspace.yml"),
    // A plain local path, not file://: setup's URL check accepts C:\\… on
    // Windows but rejects a file:// URL with backslashes.
    wsYml(listed ? [{ repo: join(grp, "child.git"), path }] : []));
  git(wsSeed, "add", "."); git(wsSeed, "commit", "-qm", "ws");
  git(base, "clone", "-q", "--bare", wsSeed, join(grp, "ws.git"));
  git(wsSeed, "checkout", "-q", "-b", "wsmr");
  writeFileSync(join(wsSeed, "REVIEW.md"), "the MR author's own policy\n");
  git(wsSeed, "add", "."); git(wsSeed, "commit", "-qm", "own mr");
  const wsMrSha = git(wsSeed, "rev-parse", "HEAD");
  git(wsSeed, "push", "-q", join(grp, "ws.git"), "wsmr:refs/merge-requests/3/head");
  const ws = join(base, "ws");
  git(base, "clone", "-q", join(grp, "ws.git"), ws);
  if (populate) {
    if (submodule) git(ws, "submodule", "update", "--init", "--", "child");
    else git(base, "clone", "-q", join(grp, "child.git"), join(ws, "child"));
  }
  return { ws, mainSha, mrSha, wsMrSha };
}

// The child's HEAD, or null when setup did not clone it (a failed setup).
const childHead = (ws) => existsSync(join(ws, "child", ".git")) ? git(join(ws, "child"), "rev-parse", "HEAD") : null;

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

test("a project workspace.yml does not list exits 3 and touches nothing", () => {
  const { ws, mrSha } = fixture();
  const r = syncMr(ws, "grp/other!7", mrSha);
  assert.equal(r.status, 3);
  assert.match(r.stdout + r.stderr, /not a code repo of this workspace.*: grp\/other!7/s);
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
// The fixture's own .adlc/workspace.yml drives setup (it clones workspace.git).
const setup = (ws, extra) =>
  spawnSync(process.execPath, [BIN, "workspace", "setup", "-a", "opencode"], {
    cwd: ws, env: { ...ENV, ...extra }, encoding: "utf-8" });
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

test("setup leaves a project that is neither a code repo nor the workspace alone", () => {
  const { ws, mrSha } = fixture();
  const r = setup(ws, podEnv("grp/other!3", mrSha));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /nothing to sync/);
  assert.notEqual(childHead(ws), mrSha, "the child is not moved to the MR head");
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
  assert.notEqual(childHead(ws), mrSha, "the child is not moved to the MR head");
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

test("hosted project paths match case-insensitively; local paths stay exact", () => {
  assert.equal(urlMatchesProject("https://github.com/Foo/Bar.git", "foo/bar"), true);
  assert.equal(urlMatchesProject("git@github.com:foo/bar.git", "Foo/Bar"), true);
  assert.equal(urlMatchesProject("file:///tmp/x/Foo/Bar.git", "foo/bar"), false);
});

test("relative submodule URLs resolve against the origin the way git does", () => {
  assert.equal(resolveSubmoduleUrl("https://h/g/ws.git", "../child.git"), "https://h/g/child.git");
  assert.equal(resolveSubmoduleUrl("git@h:g/ws.git", "../child.git"), "git@h:g/child.git");
  assert.equal(resolveSubmoduleUrl("https://h/g/sub/ws.git", "../../p/c.git"), "https://h/g/p/c.git");
  assert.equal(resolveSubmoduleUrl("https://h/g/ws.git", "./x.git"), "https://h/g/ws.git/x.git");
  assert.equal(resolveSubmoduleUrl("https://h/g/ws.git", "https://o/x.git"), "https://o/x.git");
});

test("run from a subdirectory of the workspace, it still finds the workspace root", () => {
  const { ws, mrSha } = fixture();
  mkdirSync(join(ws, "deep", "er"), { recursive: true });
  const r = syncMr(join(ws, "deep", "er"), "grp/child!7", mrSha);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(git(join(ws, "child"), "rev-parse", "HEAD"), mrSha);
  assert.equal(existsSync(join(ws, "deep", "er", ".adlc")), false, "nothing is created in the subdirectory");
});

test("run from a submodule's own folder, it resolves to the superproject", () => {
  const { ws, mrSha } = fixture({ populate: true });
  const r = syncMr(join(ws, "child"), "grp/child!7", mrSha);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(git(join(ws, "child"), "rev-parse", "HEAD"), mrSha);
});

test("outside any git repository it exits 3", () => {
  const dir = mkdtempSync(join(tmpdir(), "sync-mr-nogit-"));
  const r = syncMr(dir, "grp/child!7", "a".repeat(40));
  assert.equal(r.status, 3);
});

test("a project that matches nothing writes no submodule config", () => {
  const { ws, mrSha } = fixture();
  const r = syncMr(ws, "grp/other!7", mrSha);
  assert.equal(r.status, 3);
  const cfg = spawnSync("git", ["config", "--get", "submodule.child.url"], { cwd: ws, env: ENV, encoding: "utf-8" });
  assert.equal(cfg.status, 1, "git submodule init must not have run for an unmatched project");
});

// A workspace whose workspace.yml is hostile: the entries are data, never run.
function hostile(entries) {
  const dir = mkdtempSync(join(tmpdir(), "sync-mr-hostile-"));
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, ".adlc"));
  writeFileSync(join(dir, ".adlc", "workspace.yml"), wsYml(entries));
  git(dir, "add", "."); git(dir, "commit", "-qm", "x");
  git(dir, "remote", "add", "origin", "https://h/grp/ws.git");
  return dir;
}

test("a workspace.yml path that escapes the workspace exits 2", () => {
  const dir = hostile([{ repo: "https://h/grp/child.git", path: "../escape" }]);
  const r = syncMr(dir, "grp/child!7", "a".repeat(40));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /escapes the workspace/);
});

test("an ext:: or file: repo URL never matches a project and runs nothing", () => {
  const marker = join(tmpdir(), `sync-mr-pwned-${process.pid}`);
  const dir = hostile([
    { repo: `"ext::sh -c touch ${marker}"`, path: "a" },
    { repo: "file:///etc/passwd", path: "b" },
  ]);
  const r = syncMr(dir, "grp/child!7", "a".repeat(40));
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(existsSync(marker), false, "the ext:: command must not run");
});

// ── the allowlist is workspace.yml (ADR-layered-review-policy rule 1) ────────
test("a code repo that is not a submodule (dw-workspace) is put on the MR head by setup", () => {
  const { ws, mrSha } = fixture({ submodule: false });
  assert.equal(existsSync(join(ws, ".gitmodules")), false);
  const r = setup(ws, podEnv("grp/child!7", mrSha));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(git(join(ws, "child"), "rev-parse", "HEAD"), mrSha);
});

test("sync-mr moves an already cloned non-submodule code repo", () => {
  const { ws, mainSha, mrSha } = fixture({ submodule: false, populate: true });
  assert.equal(git(join(ws, "child"), "rev-parse", "HEAD"), mainSha);
  const r = syncMr(ws, "grp/child!7", mrSha);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(git(join(ws, "child"), "rev-parse", "HEAD"), mrSha);
});

test("a listed code repo that is neither cloned nor a submodule exits 1 and names setup", () => {
  const { ws, mrSha } = fixture({ submodule: false });
  const r = syncMr(ws, "grp/child!7", mrSha);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /not cloned: run adlc-cli workspace setup first/);
  assert.equal(existsSync(join(ws, "child")), false, "sync-mr never clones by itself");
});

test(".gitmodules is not read: a submodule workspace.yml does not list exits 3", () => {
  const { ws, mrSha } = fixture({ listed: false });
  const r = syncMr(ws, "grp/child!7", mrSha);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(existsSync(join(ws, "child", ".git")), false);
  const cfg = spawnSync("git", ["config", "--get", "submodule.child.url"], { cwd: ws, env: ENV, encoding: "utf-8" });
  assert.equal(cfg.status, 1, "no submodule init for an unlisted project");
});

test("an entry under .adlc/ (the pinned skills copy) is not a code repo", () => {
  const { ws, mrSha } = fixture({ submodule: false, path: ".adlc/vendor/child" });
  const r = syncMr(ws, "grp/child!7", mrSha);
  assert.equal(r.status, 3, r.stdout + r.stderr);
});

test("an unreadable workspace.yml exits 2", () => {
  const { ws, mrSha } = fixture();
  writeFileSync(join(ws, ".adlc", "workspace.yml"), "{ not json");
  const r = syncMr(ws, "grp/child!7", mrSha);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /cannot read/);
});

test("a worktree directory deleted by hand does not block the retry", () => {
  const { ws, wsMrSha } = fixture();
  assert.equal(setup(ws, podEnv("grp/ws!3", wsMrSha)).status, 0);
  const wt = join(ws, ".adlc", "worktrees", `factory-review-${wsMrSha.slice(0, 7)}`);
  rmSync(wt, { recursive: true, force: true });
  const again = setup(ws, podEnv("grp/ws!3", wsMrSha));
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(git(wt, "rev-parse", "HEAD"), wsMrSha);
});

test("the review worktree does not dirty the workspace root", () => {
  const { ws, wsMrSha } = fixture();
  assert.equal(setup(ws, podEnv("grp/ws!3", wsMrSha)).status, 0);
  // .adlc/workspace.yml is the test helper's own file; the worktree must not show.
  assert.doesNotMatch(git(ws, "status", "--porcelain", "-uall"), /worktrees/, "the review worktree is excluded locally");
  assert.equal(git(ws, "diff", "--cached", "--name-only"), "");
});

test("run from inside a review worktree, sync-mr resolves to the workspace, not the worktree", () => {
  const { ws, mrSha, wsMrSha } = fixture();
  assert.equal(setup(ws, podEnv("grp/ws!3", wsMrSha)).status, 0);
  const wt = join(ws, ".adlc", "worktrees", `factory-review-${wsMrSha.slice(0, 7)}`);
  const r = syncMr(wt, "grp/child!7", mrSha);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(git(join(ws, "child"), "rev-parse", "HEAD"), mrSha);
  assert.equal(existsSync(join(wt, ".adlc", "worktrees")), false, "nothing nested inside the worktree");
});

test("a review pod with a malformed --head fails setup loudly instead of skipping", () => {
  const { ws, mrSha } = fixture();
  const r = setup(ws, {
    WORKFLOW_INPUTS: JSON.stringify({ issue_ref: "grp/child!7" }),
    TASK_INSTRUCTION: "/factory-review --pr grp/child!7 --head abc123",
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /valid 40-hex --head/);
  assert.notEqual(childHead(ws), mrSha, "the child is not moved to the MR head");
});

test("a review pod whose --pr differs from issue_ref fails setup loudly", () => {
  const { ws, mrSha } = fixture();
  const r = setup(ws, {
    WORKFLOW_INPUTS: JSON.stringify({ issue_ref: "grp/child!7" }),
    TASK_INSTRUCTION: `/factory-review --pr grp/other!9 --head ${mrSha}`,
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /does not match/);
});

test("a .git/info/exclude without a final newline still gets a working entry", () => {
  const { ws, wsMrSha } = fixture();
  const ex = join(ws, ".git", "info", "exclude");
  writeFileSync(ex, "# hand edited, no newline at the end\n*.tmp".trimEnd());
  assert.equal(readFileSync(ex, "utf-8").endsWith("\n"), false);
  assert.equal(setup(ws, podEnv("grp/ws!3", wsMrSha)).status, 0);
  assert.ok(readFileSync(ex, "utf-8").split("\n").includes(".adlc/worktrees/"), "the entry is on its own line");
  assert.doesNotMatch(git(ws, "status", "--porcelain", "-uall"), /worktrees/);
});

test("a workspace using a separate git dir still resolves from inside a review worktree", () => {
  const { ws, mrSha, wsMrSha } = fixture();
  const base = mkdtempSync(join(tmpdir(), "sync-mr-sepgit-"));
  const ws2 = join(base, "ws");
  git(base, "clone", "-q", "--separate-git-dir", join(base, "gitdir"), git(ws, "remote", "get-url", "origin"), ws2);
  assert.equal(setup(ws2, podEnv("grp/ws!3", wsMrSha)).status, 0);
  const wt = join(ws2, ".adlc", "worktrees", `factory-review-${wsMrSha.slice(0, 7)}`);
  const r = syncMr(wt, "grp/child!7", mrSha);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(existsSync(join(wt, ".adlc", "worktrees")), false, "nothing nested inside the worktree");
});

test("a --head followed by more word characters is malformed, not accepted", () => {
  const { ws, mrSha } = fixture();
  const r = setup(ws, {
    WORKFLOW_INPUTS: JSON.stringify({ issue_ref: "grp/child!7" }),
    TASK_INSTRUCTION: `/factory-review --pr grp/child!7 --head ${mrSha}_x`,
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /valid 40-hex --head/);
});

test("Windows paths (D:\\a\\grp\\ws.git) resolve and match like POSIX ones", () => {
  assert.equal(projectPathOfUrl("D:\\a\\x\\grp\\child.git"), "a/x/grp/child");
  assert.equal(urlMatchesProject("D:\\a\\x\\grp\\child.git", "grp/child"), true);
  assert.equal(urlMatchesProject("D:/a/x/grp/child.git", "grp/child"), true);
  assert.equal(urlMatchesProject("D:\\a\\x\\grp\\childish.git", "grp/child"), false);
  assert.equal(resolveSubmoduleUrl("D:\\a\\grp\\ws.git", "../child.git"), "D:/a/grp/child.git");
  assert.equal(urlMatchesProject(resolveSubmoduleUrl("D:\\a\\grp\\ws.git", "../child.git"), "grp/child"), true);
});

test("UNC and mixed-case Windows origins match; POSIX local paths stay case-sensitive", () => {
  assert.equal(urlMatchesProject("\\\\srv\\share\\grp\\child.git", "grp/child"), true);
  assert.equal(urlMatchesProject("//srv/share/grp/child.git", "grp/child"), true);
  assert.equal(urlMatchesProject("\\\\SRV\\Share\\Grp\\Child.git", "grp/child"), true);
  assert.equal(urlMatchesProject("D:\\A\\Grp\\Child.git", "grp/child"), true);
  assert.equal(urlMatchesProject("/srv/Grp/Child.git", "grp/child"), false);
  assert.equal(urlMatchesProject("\\\\srv\\share\\grp\\childish.git", "grp/child"), false);
  assert.equal(resolveSubmoduleUrl("\\\\srv\\share\\grp\\ws.git", "../child.git"), "//srv/share/grp/child.git");
});

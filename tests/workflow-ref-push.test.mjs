import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../bin/adlc-cli.mjs", import.meta.url));

function git(args, cwd, input) {
  return execFileSync("git", args, { cwd, input, encoding: "utf-8" });
}

function initRemote() {
  const root = mkdtempSync(join(tmpdir(), "adlc-refpush-"));
  const bare = join(root, "origin.git");
  git(["init", "--bare", "-b", "main", bare]);
  const clone = join(root, "clone");
  git(["clone", "--quiet", bare, clone]);
  git(["config", "user.email", "t@t"], clone);
  git(["config", "user.name", "t"], clone);
  git(["commit", "-m", "init", "--allow-empty"], clone);
  git(["push", "--quiet", "origin", "HEAD:refs/heads/main"], clone);
  return { root, bare, clone };
}

function seedRunDir(clone, runId, files) {
  const runDir = join(clone, ".adlc/workflows/runs", runId);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(runDir, rel, ".."), { recursive: true });
    writeFileSync(join(runDir, rel), body);
  }
  return runDir;
}

function runPush(clone, runId, env = {}) {
  let stdout = "", stderr = "", status = 0;
  try {
    stdout = execFileSync(process.execPath, [CLI, "workflow", "ref", "push", runId], {
      cwd: clone, encoding: "utf-8", env: { ...process.env, ...env },
    });
  } catch (exc) {
    status = exc.status ?? 1; stdout = exc.stdout ?? ""; stderr = exc.stderr ?? String(exc.message);
  }
  return { status, stdout, stderr };
}

function refCommit(bare, runId) {
  try {
    return git(["rev-parse", `refs/factory-runs/${runId}^{commit}`], bare).trim();
  } catch {
    return null;
  }
}

function refEntry(bare, runId, path) {
  const c = refCommit(bare, runId);
  if (!c) return null;
  try {
    return git(["show", `${c}:${path}`], bare);
  } catch {
    return null;
  }
}

describe("workflow ref push (#388)", () => {
  let remote;
  before(() => { remote = initRemote(); });
  after(() => { rmSync(remote.root, { recursive: true, force: true }); });

  it("pushes a local run dir as the run ref (G3: ref on origin)", () => {
    seedRunDir(remote.clone, "run-plain", { "steps/review-head-claim.log": "claim proceed\n" });
    const r = runPush(remote.clone, "run-plain");
    assert.equal(r.status, 0, r.stderr);
    assert.match(refEntry(remote.bare, "run-plain", "steps/review-head-claim.log"), /claim proceed/);
  });

  it("union-merges: a second pod's push keeps the first pod's logs (self-heal child)", () => {
    seedRunDir(remote.clone, "run-merge", { "steps/review-head-claim.log": "parent\n" });
    assert.equal(runPush(remote.clone, "run-merge").status, 0);
    const clone2 = join(remote.root, "clone2");
    git(["clone", "--quiet", remote.bare, clone2]);
    git(["config", "user.email", "t@t"], clone2);
    git(["config", "user.name", "t"], clone2);
    seedRunDir(clone2, "run-merge", { "steps/self-heal-run-review.log": "child\n" });
    const r = runPush(clone2, "run-merge");
    assert.equal(r.status, 0, r.stderr);
    assert.match(refEntry(remote.bare, "run-merge", "steps/review-head-claim.log"), /parent/, "parent log survives the child's push");
    assert.match(refEntry(remote.bare, "run-merge", "steps/self-heal-run-review.log"), /child/, "child log lands");
  });

  it("collision: the pushing pod's version wins on the same path", () => {
    seedRunDir(remote.clone, "run-collide", { "steps/run-review.log": "v1\n" });
    assert.equal(runPush(remote.clone, "run-collide").status, 0);
    seedRunDir(remote.clone, "run-collide", { "steps/run-review.log": "v2-newer\n" });
    assert.equal(runPush(remote.clone, "run-collide").status, 0);
    assert.match(refEntry(remote.bare, "run-collide", "steps/run-review.log"), /v2-newer/);
  });

  it("caps a huge log and keeps head+tail, redacted (G2 contract at push time)", () => {
    const big = "x".repeat(300) + "\n" + "y".repeat(300) + "\nSECRET: glpat-abc123def456ghi789\n" + "z".repeat(4000);
    seedRunDir(remote.clone, "run-cap", { "steps/run-review.log": big });
    const r = runPush(remote.clone, "run-cap", { ADLC_STEP_LOG_MAX_BYTES: "2048" });
    assert.equal(r.status, 0, r.stderr);
    const stored = refEntry(remote.bare, "run-cap", "steps/run-review.log");
    assert.ok(stored.length <= 4096, `stored ${stored.length} bytes`);
    assert.match(stored, /x{10,}/, "head kept");
    assert.match(stored, /z{10,}/, "tail kept");
    assert.match(stored, /omitted/);
    assert.doesNotMatch(stored, /glpat-abc123def456ghi789/, "redacted at push");
    assert.match(stored, /\*\*\*/, "token masked");
  });

  it("missing run dir exits non-zero (a miswired template must be visible)", () => {
    const r = runPush(remote.clone, "run-nope");
    assert.notEqual(r.status, 0);
  });

  it("push failure stays fail-soft: exit 0 (a failed ref push never fails the run)", () => {
    seedRunDir(remote.clone, "run-soft", { "steps/run-review.log": "x\n" });
    // A bare remote that rejects non-fast-forward updates is the real
    // deployment shape; a missing remote URL fails the same way.
    git(["remote", "set-url", "origin", "https://invalid.invalid/no.git"], remote.clone);
    const r = runPush(remote.clone, "run-soft");
    assert.equal(r.status, 0, `expected fail-soft exit 0, got ${r.status}: ${r.stderr}`);
  });

  it("union-merge skips remote traversal paths (PR #146 review guard)", () => {
    // Restore origin URL in case a prior test (fail-soft) hijacked it.
    git(["remote", "set-url", "origin", remote.bare], remote.clone);
    seedRunDir(remote.clone, "run-traversal", { "steps/ok.log": "fine\n" });
    assert.equal(runPush(remote.clone, "run-traversal").status, 0);
    // Build a hostile ref on origin: a tree whose blob paths spell ".."
    // (project-root escape) and a backslash segment (Windows escape).
    const seed = join(remote.root, "hostile-seed");
    git(["init", "--quiet", seed]);
    git(["config", "user.email", "t@t"], seed);
    git(["config", "user.name", "t"], seed);
    mkdirSync(join(seed, "steps"), { recursive: true });
    writeFileSync(join(seed, "steps", "evil.log"), "hostile\n");
    git(["add", "."], seed);
    git(["commit", "--quiet", "-m", "hostile"], seed);
    const blob = git(["rev-parse", "HEAD:steps/evil.log"], seed).trim();
    const binBlob = Buffer.from(blob, "hex");
    const entry = (name) => Buffer.concat([
      Buffer.from("100644 " + name + "\0", "utf-8"), binBlob,
    ]);
    const rawTree = Buffer.concat([entry("../../evil-escape.log"), entry("steps\\backslash.log")]);
    const hostileTree = execFileSync("git", ["hash-object", "-t", "tree", "--stdin", "-w", "--literally"], {
      cwd: seed, input: rawTree,
    }).toString().trim();
    const commit = git(["commit-tree", hostileTree, "-m", "hostile tree"], seed).trim();
    git(["update-ref", "refs/factory-runs/run-traversal", commit], seed);
    // Push the hostile ref directly to origin (remote.bare), replacing the
    // legit ref this pod pushed a moment ago.
    git(["push", "--quiet", "--force", remote.bare, "refs/factory-runs/run-traversal:refs/factory-runs/run-traversal"], seed);
    // Run push with TMPDIR inside the clone so a traversal escapes into the
    // clone root where we can detect it.
    const tmpDir = join(remote.clone, "tmp");
    mkdirSync(tmpDir, { recursive: true });
    const r = runPush(remote.clone, "run-traversal", { TMPDIR: tmpDir });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(join(remote.clone, "evil-escape.log")), false, ".. path must not escape into the project root");
    assert.equal(existsSync(join(remote.clone, "steps\\backslash.log")), false, "backslash path must not escape");
    // The legitimate local log survives the union-merge.
    assert.match(refEntry(remote.bare, "run-traversal", "steps/ok.log"), /fine/, "legit log survives");
  });
});

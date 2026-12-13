// `adlc-cli workspace sync-mr <group/project!iid|#n> <head-sha>` — put the child
// repo of a workspace's submodule on a review request's exact head (a GitLab MR
// `!iid` or a GitHub PR `#n`), so the
// review runs on the parent workspace's checkout (adlc-workspace#297, DW
// onboarding ADR D7). Everything it needs is in the review pod's own arguments
// (`/factory-review --pr <mr_ref> --head <head_sha>`): the project path, the MR
// number and the commit. No tracker call, and no provider-specific ref: the
// head is fetched by its SHA, which GitLab and GitHub both serve.
//
//   1. Map the MR's project to a submodule through the workspace's
//      .gitmodules. `.gitmodules` is the only allowlist: a project it does not
//      list exits 3 and nothing else happens.
//   2. Populate the submodule when startup did not (`workspace setup` already
//      does for entries under `workspace.git`).
//   3. Fetch the head SHA inside it and check it out detached. The parent's recorded pointer is never staged or committed.
//   An MR of the workspace's own repo gets an isolated worktree instead.
//
// Exit codes: 0 synced (prints `path=` and `head=`), 1 git failed, 2 usage,
// 3 the project is not a submodule of this workspace.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { out, error, failure, success } from "../ui/index.mjs";

// `<group>/<project>!<iid>` (GitLab MR) or `<owner>/<repo>#<n>` (GitHub PR).
const MR_REF = /^((?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)+[A-Za-z0-9_][A-Za-z0-9._-]*)[!#]([0-9]+)$/;
const SHA = /^[0-9a-f]{40}$/;

const within = (root, p) => {
  const r = relative(root, p);
  return r !== "" && !r.startsWith("..") && !isAbsolute(r);
};

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  return { ok: r.status === 0, stdout: (r.stdout || "").trim(), stderr: (r.stderr || "").trim() };
}

// `host`-less project path of a git remote URL: https://h/g/p.git,
// ssh://git@h/g/p.git and git@h:g/p.git all give `g/p`. A file:// URL keeps its
// absolute path (callers match it on a path suffix).
export function projectPathOfUrl(url) {
  let rest = url.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (scheme) {
    rest = rest.slice(scheme[0].length);
    if (scheme[1].toLowerCase() !== "file") rest = rest.replace(/^[^/]*\//, "");
  } else {
    rest = rest.replace(/^[^@/]*@?[^:/]*:/, "");
  }
  return rest.replace(/\/+$/, "").replace(/\.git$/, "").replace(/^\/+/, "");
}

export function urlMatchesProject(url, project) {
  const p = projectPathOfUrl(url);
  // A local origin (file:// or a plain path) leaves a filesystem path, not a
  // host-less project path: match on the trailing path segments.
  if (/^(file:\/\/|\/)/i.test(url.trim())) return p === project || p.endsWith(`/${project}`);
  // Hosted project paths (GitHub, GitLab) are case-insensitive.
  return p.toLowerCase() === project.toLowerCase();
}

// A submodule URL `./x` or `../x` is relative to the workspace's origin URL,
// the way git resolves it: each `../` drops one trailing path component.
export function resolveSubmoduleUrl(origin, url) {
  if (!/^\.\.?\//.test(url) || !origin) return url;
  let base = origin.trim().replace(/\/+$/, "");
  let rest = url;
  for (;;) {
    if (rest.startsWith("./")) rest = rest.slice(2);
    else if (rest.startsWith("../")) {
      rest = rest.slice(3);
      base = /\/[^/]*$/.test(base) ? base.replace(/\/[^/]*$/, "") : base.replace(/:[^:]*$/, ":");
    } else break;
  }
  return base.endsWith(":") ? `${base}${rest}` : `${base}/${rest}`;
}

// [{ name, path, url }] for every submodule in .gitmodules, with `url`
// resolved against the workspace's origin. Read-only: it writes no config, so a
// project that matches nothing leaves the workspace untouched.
export function listSubmodules(root) {
  const r = git(root, ["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"]);
  if (!r.ok) return [];
  const origin = git(root, ["remote", "get-url", "origin"]).stdout;
  const subs = [];
  for (const line of r.stdout.split("\n")) {
    const m = /^submodule\.(.+)\.path (.+)$/.exec(line);
    if (!m) continue;
    const [, name, path] = m;
    const raw = git(root, ["config", "-f", ".gitmodules", "--get", `submodule.${name}.url`]).stdout;
    subs.push({ name, path, url: resolveSubmoduleUrl(origin, raw) });
  }
  return subs;
}

export function syncMr(root, mrRef, headSha) {
  const ref = MR_REF.exec(mrRef || "");
  if (!ref || !SHA.test(headSha || "")) {
    return { code: 2, message: "usage: adlc-cli workspace sync-mr <group/project!iid | owner/repo#n> <40-char head sha>" };
  }
  const [, project] = ref;
  const sub = listSubmodules(root).find((s) => s.url && urlMatchesProject(s.url, project));
  if (!sub) return { code: 3, message: `not a submodule of this workspace: ${mrRef}` };
  if (!within(root, join(root, sub.path))) {
    return { code: 2, message: `submodule path escapes the workspace: ${sub.path}` };
  }

  const dir = join(root, sub.path);
  git(root, ["submodule", "init", "--", sub.path]);
  if (!existsSync(join(dir, ".git"))) {
    const up = git(root, ["submodule", "update", "--init", "--", sub.path]);
    if (!up.ok) return { code: 1, message: `git submodule update failed for ${sub.path}: ${up.stderr}` };
  }
  const fetch = git(dir, ["fetch", "origin", headSha]);
  if (!fetch.ok) return { code: 1, message: `cannot fetch ${headSha} in ${sub.path}: ${fetch.stderr}` };
  const co = git(dir, ["checkout", "--detach", headSha]);
  if (!co.ok) return { code: 1, message: `cannot check out ${headSha} in ${sub.path}: ${co.stderr}` };
  return { code: 0, path: sub.path, head: headSha };
}

// An MR of the workspace's own repo: put its exact head in an isolated detached
// worktree (.adlc/worktrees/factory-review-<sha7>), never in the workspace
// root. The root stays on the base branch, so the review's policy files
// (REVIEW.md, skills) are the base's, not the MR author's.
export function checkoutOwnMr(root, mrRef, headSha) {
  const ref = MR_REF.exec(mrRef || "");
  if (!ref || !SHA.test(headSha || "")) {
    return { code: 2, message: "usage: adlc-cli workspace sync-mr <group/project!iid | owner/repo#n> <40-char head sha>" };
  }
  const [, project] = ref;
  const origin = git(root, ["remote", "get-url", "origin"]);
  if (!origin.ok || !urlMatchesProject(origin.stdout, project)) {
    return { code: 3, message: `not a submodule of this workspace: ${mrRef}` };
  }
  const rel = join(".adlc", "worktrees", `factory-review-${headSha.slice(0, 7)}`);
  // Never reuse a checkout: an earlier review may have left it edited or stale.
  // A new review of the same head needs a new head (push an empty commit).
  if (existsSync(join(root, rel))) {
    return {
      code: 1,
      message: `${rel} already exists (an earlier review of this head). Remove it, or push a new commit (an empty commit works) so the head changes.`,
    };
  }
  const fetch = git(root, ["fetch", "origin", headSha]);
  if (!fetch.ok) return { code: 1, message: `cannot fetch ${headSha}: ${fetch.stderr}` };
  const add = git(root, ["worktree", "add", "--detach", rel, headSha]);
  if (!add.ok) return { code: 1, message: `cannot create ${rel} at ${headSha}: ${add.stderr}` };
  return { code: 0, path: rel, head: headSha };
}

// Submodule first, then the workspace's own repo; 3 when it is neither.
export function syncReviewMr(root, mrRef, headSha) {
  const sub = syncMr(root, mrRef, headSha);
  return sub.code === 3 ? checkoutOwnMr(root, mrRef, headSha) : sub;
}

// The review pod's own arguments (adlc-argo-wf review WorkflowTemplate):
// WORKFLOW_INPUTS.issue_ref is the review ref and TASK_INSTRUCTION is
// `/factory-review … --head <sha>`. A GitHub PR ref (`o/r#n`) has the same
// shape as a mission pod's issue ref, so the instruction is what tells them
// apart. Anything else (a mission pod, a local shell) yields null, so
// `workspace setup` stays a no-op for it.
export function reviewMrFromEnv(env = process.env) {
  let ref;
  try {
    ref = JSON.parse(env.WORKFLOW_INPUTS || "{}").issue_ref;
  } catch {
    return null;
  }
  const head = /^\s*\/factory-review\b[^\n]*--head\s+([0-9a-f]{40})\b/.exec(env.TASK_INSTRUCTION || "");
  if (typeof ref !== "string" || !MR_REF.test(ref) || !head) return null;
  return { mrRef: ref, head: head[1] };
}

// The workspace root from anywhere inside it: the superproject when run from a
// submodule's folder, else the repository's top level. Null outside a repo.
export function workspaceRoot(cwd) {
  const sup = git(cwd, ["rev-parse", "--show-superproject-working-tree"]);
  if (sup.ok && sup.stdout) return sup.stdout;
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  return top.ok && top.stdout ? top.stdout : null;
}

export async function cmdWorkspaceSyncMr(args) {
  const root = workspaceRoot(process.cwd());
  if (!root) {
    error("not inside a git workspace");
    return 3;
  }
  const result = syncReviewMr(root, args[0], args[1]);
  if (result.code === 0) {
    out(`path=${result.path}`);
    out(`head=${result.head}`);
    success(`${result.path} is on ${result.head.slice(0, 8)}`);
    return 0;
  }
  (result.code === 3 ? error : failure)(result.message);
  return result.code;
}

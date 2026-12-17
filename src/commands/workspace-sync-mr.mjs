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
import { existsSync, readFileSync, appendFileSync, mkdirSync } from "node:fs";
import { join, relative, isAbsolute, dirname, resolve } from "node:path";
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
  // Windows paths (D:\a\grp\ws.git) use backslashes: treat them as `/`.
  let rest = url.trim().replace(/\\/g, "/");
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
  const u = url.trim().replace(/\\/g, "/");
  // A local origin (file://, a plain path, `D:/…`, a UNC `//srv/share/…`)
  // leaves a filesystem path, not a host-less project path: match on the
  // trailing path segments.
  if (/^(file:\/\/|\/|[a-z]:\/)/i.test(u)) {
    // Windows paths (drive letter or UNC) are case-insensitive.
    if (/^([a-z]:\/|\/\/(?!\/))/i.test(u)) return p.toLowerCase() === project.toLowerCase() || p.toLowerCase().endsWith(`/${project.toLowerCase()}`);
    return p === project || p.endsWith(`/${project}`);
  }
  // Hosted project paths (GitHub, GitLab) are case-insensitive.
  return p.toLowerCase() === project.toLowerCase();
}

// A submodule URL `./x` or `../x` is relative to the workspace's origin URL,
// the way git resolves it: each `../` drops one trailing path component.
export function resolveSubmoduleUrl(origin, url) {
  if (!/^\.\.?\//.test(url) || !origin) return url;
  let base = origin.trim().replace(/\\/g, "/").replace(/\/+$/, "");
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

// Keep review worktrees out of `git status` without touching a tracked file:
// the repo's local exclude list (never committed).
function excludeLocally(root, pattern) {
  const p = git(root, ["rev-parse", "--git-path", "info/exclude"]);
  if (!p.ok || !p.stdout) return;
  const file = resolve(root, p.stdout);
  try {
    const current = existsSync(file) ? readFileSync(file, "utf-8") : "";
    if (current.split("\n").includes(pattern)) return;
    mkdirSync(dirname(file), { recursive: true });
    // A hand-edited file may lack a final newline: never glue onto its last line.
    appendFileSync(file, `${current && !current.endsWith("\n") ? "\n" : ""}${pattern}\n`);
  } catch {
    // best effort: a read-only .git only leaves the worktree visible in status
  }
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
  // A worktree directory deleted by hand leaves a registration that blocks the
  // next `worktree add`; prune drops only entries whose directory is gone.
  git(root, ["worktree", "prune"]);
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
  excludeLocally(root, ".adlc/worktrees/");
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
  const instruction = env.TASK_INSTRUCTION || "";
  if (typeof ref !== "string" || !MR_REF.test(ref) || !/^\s*\/factory-review\b/.test(instruction)) return null;
  // From here the pod is a review pod: a malformed pair is an error, not a skip.
  const head = /--head\s+([0-9a-f]{40})(?!\w)/.exec(instruction);
  if (!head) return { error: `review pod without a valid 40-hex --head in TASK_INSTRUCTION (issue_ref ${ref})` };
  const pr = /--pr\s+(\S+)/.exec(instruction);
  if (pr && pr[1] !== ref) {
    return { error: `TASK_INSTRUCTION --pr ${pr[1]} does not match WORKFLOW_INPUTS issue_ref ${ref}` };
  }
  return { mrRef: ref, head: head[1] };
}

// The workspace root from anywhere inside it: the superproject when run from a
// submodule's folder, else the repository's top level. Null outside a repo.
export function workspaceRoot(cwd) {
  const sup = git(cwd, ["rev-parse", "--show-superproject-working-tree"]);
  if (sup.ok && sup.stdout) return sup.stdout;
  // Inside a linked worktree (a review checkout) the top level is the worktree
  // itself; the workspace is the main worktree that owns the shared git dir.
  const gitDir = git(cwd, ["rev-parse", "--path-format=absolute", "--absolute-git-dir"]);
  const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (gitDir.ok && common.ok && resolve(gitDir.stdout) !== resolve(common.stdout)) {
    // A linked worktree. Review worktrees live at <root>/.adlc/worktrees/<name>,
    // which gives the root whatever the repo layout (a separate git dir makes
    // `git worktree list` name the git dir, not the working tree).
    const top = git(cwd, ["rev-parse", "--show-toplevel"]);
    const own = /^(.+)\/\.adlc\/worktrees\/[^/]+$/.exec(top.stdout);
    if (top.ok && own) return own[1];
    // Any other linked worktree: the main worktree is the first entry git lists.
    const list = git(cwd, ["worktree", "list", "--porcelain"]);
    const main = /^worktree (.+)$/m.exec(list.stdout);
    if (list.ok && main) return main[1];
  }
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

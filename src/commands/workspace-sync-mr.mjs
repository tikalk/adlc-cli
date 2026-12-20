// `adlc-cli workspace sync-mr <group/project!iid|#n> <head-sha>` — put a code
// repo of a workspace on a review request's exact head (a GitLab MR `!iid` or a
// GitHub PR `#n`), so the review runs on the parent workspace's checkout
// (adlc-workspace#297, DW onboarding ADR D7). Everything it needs is in the
// review pod's own arguments (`/factory-review --pr <mr_ref> --head
// <head_sha>`): the project path, the MR number and the commit. No tracker
// call, and no provider-specific ref: the head is fetched by its SHA, which
// GitLab and GitHub both serve.
//
//   1. Map the MR's project to a code repo through the `workspace.git` list of
//      the workspace's `.adlc/workspace.yml`. That list is the only allowlist
//      (ADR-layered-review-policy-for-workspace-child-repo-prs rule 1):
//      entries under `.adlc/` (a pinned skills copy) are not code repos, and
//      `.gitmodules` is not read, so a workspace without submodules
//      (dw-workspace) works the same. A project it does not list exits 3 and
//      nothing else happens.
//   2. Populate the repo when startup did not: a listed repo that is also a
//      submodule is checked out with `git submodule update`; any other repo
//      must already be cloned (`workspace setup` clones `workspace.git`).
//   3. Fetch the head SHA inside it and check it out detached. The parent's
//      recorded pointer is never staged or committed.
//   An MR of the workspace's own repo gets an isolated worktree instead.
//
// Exit codes: 0 synced (prints `path=` and `head=`), 1 git failed or the repo
// is not cloned, 2 usage or an unreadable workspace file, 3 the project is not
// a code repo of this workspace.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, appendFileSync, mkdirSync } from "node:fs";
import { join, relative, isAbsolute, dirname, resolve } from "node:path";
import { out, error, failure, success } from "../ui/index.mjs";
import { parseYaml } from "../utils/yaml.mjs";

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

const WORKSPACE_FILE = join(".adlc", "workspace.yml");

// The workspace file's `workspace.git` entries: `wsfile` when the caller has
// already parsed it (`workspace setup`), else root's .adlc/workspace.yml.
// Throws on a file that cannot be parsed; a workspace without one has none.
function workspaceGitEntries(root, wsfile) {
  if (wsfile === undefined) {
    const file = join(root, WORKSPACE_FILE);
    if (!existsSync(file)) return [];
    const text = readFileSync(file, "utf-8");
    wsfile = text.trim().startsWith("{") ? JSON.parse(text) : parseYaml(text);
  }
  const git = wsfile && wsfile.workspace && wsfile.workspace.git;
  return Array.isArray(git) ? git : [];
}

// [{ path, url }] for every code repo of the workspace: its `workspace.git`
// entries, minus those under `.adlc/`. `url` is resolved against the
// workspace's origin when relative. Read-only.
export function listCodeRepos(root, wsfile) {
  const origin = git(root, ["remote", "get-url", "origin"]).stdout;
  const repos = [];
  for (const e of workspaceGitEntries(root, wsfile)) {
    if (!e || typeof e.repo !== "string" || typeof e.path !== "string") continue;
    const path = e.path.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
    if (path === ".adlc" || path.startsWith(".adlc/")) continue;
    repos.push({ path, url: resolveSubmoduleUrl(origin, e.repo) });
  }
  return repos;
}

// True when `path` is a submodule path in root's .gitmodules. Only decides HOW
// a listed repo is populated, never WHETHER it is a code repo.
function isSubmodulePath(root, path) {
  if (!existsSync(join(root, ".gitmodules"))) return false;
  const r = git(root, ["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"]);
  return r.ok && r.stdout.split("\n").some((l) => l.replace(/^\S+ /, "") === path);
}

export function syncMr(root, mrRef, headSha, wsfile) {
  const ref = MR_REF.exec(mrRef || "");
  if (!ref || !SHA.test(headSha || "")) {
    return { code: 2, message: "usage: adlc-cli workspace sync-mr <group/project!iid | owner/repo#n> <40-char head sha>" };
  }
  const [, project] = ref;
  let repos;
  try {
    repos = listCodeRepos(root, wsfile);
  } catch (err) {
    return { code: 2, message: `cannot read ${WORKSPACE_FILE}: ${err.message}` };
  }
  const repo = repos.find((r) => r.url && urlMatchesProject(r.url, project));
  if (!repo) return { code: 3, message: `not a code repo of this workspace (${WORKSPACE_FILE} workspace.git): ${mrRef}` };
  if (!within(root, join(root, repo.path))) {
    return { code: 2, message: `code repo path escapes the workspace: ${repo.path}` };
  }

  const dir = join(root, repo.path);
  if (!existsSync(join(dir, ".git"))) {
    if (!isSubmodulePath(root, repo.path)) {
      return { code: 1, message: `${repo.path} is not cloned: run adlc-cli workspace setup first` };
    }
    const up = git(root, ["submodule", "update", "--init", "--", repo.path]);
    if (!up.ok) return { code: 1, message: `git submodule update failed for ${repo.path}: ${up.stderr}` };
  }
  const fetch = git(dir, ["fetch", "origin", headSha]);
  if (!fetch.ok) return { code: 1, message: `cannot fetch ${headSha} in ${repo.path}: ${fetch.stderr}` };
  const co = git(dir, ["checkout", "--detach", headSha]);
  if (!co.ok) return { code: 1, message: `cannot check out ${headSha} in ${repo.path}: ${co.stderr}` };
  return { code: 0, path: repo.path, head: headSha };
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
    return { code: 3, message: `not a code repo of this workspace: ${mrRef}` };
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

// A code repo first, then the workspace's own repo; 3 when it is neither.
// `wsfile`: the parsed workspace file, when the caller has one.
export function syncReviewMr(root, mrRef, headSha, wsfile) {
  const repo = syncMr(root, mrRef, headSha, wsfile);
  return repo.code === 3 ? checkoutOwnMr(root, mrRef, headSha) : repo;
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

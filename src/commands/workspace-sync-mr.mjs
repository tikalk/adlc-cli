// `adlc-cli workspace sync-mr <group/project!iid> <head-sha>` — put the child
// repo of a workspace's submodule on a merge request's exact head, so the
// review runs on the parent workspace's checkout (adlc-workspace#297, DW
// onboarding ADR D7). Everything it needs is in the review pod's own arguments
// (`/factory-review --pr <mr_ref> --head <head_sha>`): the project path, the MR
// number and the commit. No tracker call.
//
//   1. Map the MR's project to a submodule through the workspace's
//      .gitmodules. `.gitmodules` is the only allowlist: a project it does not
//      list exits 3 and nothing else happens.
//   2. Populate the submodule when startup did not (`workspace setup` already
//      does for entries under `workspace.git`).
//   3. Fetch refs/merge-requests/<iid>/head inside it and check the head out
//      detached. The parent's recorded pointer is never staged or committed.
//
// Exit codes: 0 synced (prints `path=` and `head=`), 1 git failed, 2 usage,
// 3 the project is not a submodule of this workspace.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { out, error, failure, success } from "../ui/index.mjs";

const MR_REF = /^((?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)+[A-Za-z0-9_][A-Za-z0-9._-]*)!([0-9]+)$/;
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
  return p === project;
}

// [{ name, path, url }] for every submodule in .gitmodules, with `url` as git
// resolves it (a relative `../x.git` against the workspace's origin).
export function listSubmodules(root) {
  const r = git(root, ["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"]);
  if (!r.ok) return [];
  const subs = [];
  for (const line of r.stdout.split("\n")) {
    const m = /^submodule\.(.+)\.path (.+)$/.exec(line);
    if (!m) continue;
    const [, name, path] = m;
    git(root, ["submodule", "init", "--", path]);
    let url = git(root, ["config", "--get", `submodule.${name}.url`]).stdout;
    if (!url) url = git(root, ["config", "-f", ".gitmodules", "--get", `submodule.${name}.url`]).stdout;
    subs.push({ name, path, url });
  }
  return subs;
}

export function syncMr(root, mrRef, headSha) {
  const ref = MR_REF.exec(mrRef || "");
  if (!ref || !SHA.test(headSha || "")) {
    return { code: 2, message: "usage: adlc-cli workspace sync-mr <group/project!iid> <40-char head sha>" };
  }
  const [, project, iid] = ref;
  const sub = listSubmodules(root).find((s) => s.url && urlMatchesProject(s.url, project));
  if (!sub) return { code: 3, message: `not a submodule of this workspace: ${mrRef}` };
  if (!within(root, join(root, sub.path))) {
    return { code: 2, message: `submodule path escapes the workspace: ${sub.path}` };
  }

  const dir = join(root, sub.path);
  if (!existsSync(join(dir, ".git"))) {
    const up = git(root, ["submodule", "update", "--init", "--", sub.path]);
    if (!up.ok) return { code: 1, message: `git submodule update failed for ${sub.path}: ${up.stderr}` };
  }
  const fetch = git(dir, ["fetch", "origin", `refs/merge-requests/${iid}/head`]);
  if (!fetch.ok) return { code: 1, message: `cannot fetch refs/merge-requests/${iid}/head in ${sub.path}: ${fetch.stderr}` };
  const co = git(dir, ["checkout", "--detach", headSha]);
  if (!co.ok) return { code: 1, message: `cannot check out ${headSha} in ${sub.path}: ${co.stderr}` };
  return { code: 0, path: sub.path, head: headSha };
}

// The review pod's own arguments (adlc-argo-wf review WorkflowTemplate):
// WORKFLOW_INPUTS.issue_ref is the MR ref and TASK_INSTRUCTION carries
// `--head <sha>`. Anything else (a mission pod's issue ref `g/p#12`, a local
// shell) yields null, so `workspace setup` stays a no-op for it.
export function reviewMrFromEnv(env = process.env) {
  let ref;
  try {
    ref = JSON.parse(env.WORKFLOW_INPUTS || "{}").issue_ref;
  } catch {
    return null;
  }
  const head = /--head\s+([0-9a-f]{40})\b/.exec(env.TASK_INSTRUCTION || "");
  if (typeof ref !== "string" || !MR_REF.test(ref) || !head) return null;
  return { mrRef: ref, head: head[1] };
}

export async function cmdWorkspaceSyncMr(args) {
  const result = syncMr(process.cwd(), args[0], args[1]);
  if (result.code === 0) {
    out(`path=${result.path}`);
    out(`head=${result.head}`);
    success(`${result.path} is on ${result.head.slice(0, 8)}`);
    return 0;
  }
  (result.code === 3 ? error : failure)(result.message);
  return result.code;
}

// Trigger commands: render backend-neutral trigger bindings (ADR-511).
// v1 scope: argo-events only. Reads `factory.triggers` from
// .adlc/workspace.yml, emits collector values (open.* included).

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parseYaml } from "../utils/yaml.mjs";
import { error, out } from "../ui/index.mjs";
import { printTriggerHelp } from "../help.mjs";

const WORKSPACE_FILE = ".adlc/workspace.yml";
const RATE_UNITS = ["Second", "Minute", "Hour"];

function isPositiveInt(v) {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

export function validateOpen(open, where) {
  if (open === undefined) return null;
  if (typeof open !== "object" || open === null) return `${where}: open must be a mapping`;
  if (typeof open.enabled !== "boolean") return `${where}: open.enabled must be boolean`;
  if (!isPositiveInt(open.titleMax)) return `${where}: open.titleMax must be a positive integer`;
  if (!isPositiveInt(open.detailsMax)) return `${where}: open.detailsMax must be a positive integer`;
  const rl = open.rateLimit ?? {};
  if (!RATE_UNITS.includes(rl.unit)) return `${where}: open.rateLimit.unit must be one of: ${RATE_UNITS.join(", ")}`;
  if (!isPositiveInt(rl.requestsPerUnit)) return `${where}: open.rateLimit.requestsPerUnit must be a positive integer`;
  return null;
}

export function triggersToCollectors(triggers) {
  const problems = [];
  const collectors = {};
  for (const t of triggers ?? []) {
    const where = `trigger ${t?.name ?? "?"}`;
    if (!t?.name) { problems.push(`${where}: name required`); continue; }
    if (typeof t.workflow !== "string" || !t.workflow) { problems.push(`${where}: workflow required`); continue; }
    if (t.on !== undefined && (typeof t.on !== "object" || t.on === null || Array.isArray(t.on))) { problems.push(`${where}: on must be a mapping (v1 ignores its contents)`); continue; }
    const c = t?.collector;
    if (!c) { problems.push(`${where}: collector required`); continue; }
    if (c.kind !== "slack") { problems.push(`${where}: unknown collector kind ${JSON.stringify(c.kind ?? null)} (v1 supports: slack)`); continue; }
    if (!Array.isArray(c.channelIds) || !c.channelIds.length) { problems.push(`${where}: channelIds required`); continue; }
    if (!Array.isArray(c.projectPaths) || !c.projectPaths.length) { problems.push(`${where}: projectPaths required`); continue; }
    const bad = validateOpen(c.open, where);
    if (bad) { problems.push(bad); continue; }
    const col = { kind: "slack", channelIds: c.channelIds, projectPaths: c.projectPaths };
    if (c.open) col.open = c.open;
    collectors[t.name] = col;
  }
  return { collectors, problems };
}

function toYaml(obj, indent = 0) {
  // Minimal JSON→YAML for our shapes: mappings + string/bool/int scalars +
  // lists of scalars or mappings. Keys are ours (no quoting needed); all
  // string VALUES are double-quoted so YAML-significant spellings
  // (true, null, 1.0, trailing #) never reinterpret on load.
  const pad = "  ".repeat(indent);
  if (obj === null || obj === undefined) return "null";
  if (typeof obj === "boolean" || typeof obj === "number") return String(obj);
  if (typeof obj === "string") return JSON.stringify(obj);
  if (Array.isArray(obj)) {
    if (!obj.length) return "[]";
    return obj
      .map((v) => {
        if (v === null || typeof v !== "object") return `\n${pad}- ${toYaml(v, 0)}`;
        const inner = toYaml(v, indent + 1).split("\n").slice(1);
        const [first, ...rest] = inner;
        const head = first.slice((indent + 1) * 2);
        return [`\n${pad}- ${head}`, ...rest].join("\n");
      })
      .join("");
  }
  return Object.keys(obj)
    .map((k) => {
      const v = obj[k];
      if (v === null || typeof v !== "object") return `\n${pad}${k}: ${toYaml(v, 0)}`;
      return `\n${pad}${k}:${toYaml(v, indent + 1)}`;
    })
    .join("");
}

export async function cmdTriggerRender(args, flags) {
  // Synchronous by design: the render is local YAML-in/YAML-out, sub-second.
  // No detached path (F4 decision) — a slow network/backend render would
  // revisit this, with fds redirected per ADR-heartbeat, never inherited.
  const backend = flags.backend;
  if (backend !== "argo-events") {
    error(`--backend must be argo-events (got: ${backend ?? "(missing)"})`);
    return 1;
  }
  const wsPath = join(process.cwd(), WORKSPACE_FILE);
  if (!existsSync(wsPath)) {
    error(`${WORKSPACE_FILE} not found`);
    return 1;
  }
  let ws;
  try {
    ws = parseYaml(readFileSync(wsPath, "utf8"));
  } catch (e) {
    error(`cannot parse ${WORKSPACE_FILE}: ${e.message}`);
    return 1;
  }
  const name = ws?.factory?.name ?? ws?.name ?? "workspace";
  // Chart workspace keys are slugs; a raw name lands in Helm values YAML.
  if (typeof name !== "string" || name.length > 42 || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) {
    error("workspace name must match ^[A-Za-z0-9][A-Za-z0-9_-]*$ and be 42 characters or fewer");
    return 1;
  }
  const { collectors, problems } = triggersToCollectors(ws?.factory?.triggers);
  if (problems.length) {
    for (const p of problems) error(p);
    return 1;
  }
  out(`workspaces:\n  ${name}:\n    collectors:${toYaml(collectors, 3)}`);
  return 0;
}

export async function cmdTrigger(args, flags) {
  const sub = args[0] ?? "help";
  if (sub === "render") return cmdTriggerRender(args.slice(1), flags);
  if (sub === "help") {
    printTriggerHelp();
    return 0;
  }
  error(`Unknown trigger command: "${sub}"`);
  printTriggerHelp();
  return 1;
}

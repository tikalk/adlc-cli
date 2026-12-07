// Trigger commands: render backend-neutral trigger bindings (ADR-511).
// v1 scope: argo-events only. Reads `factory.triggers` from
// .adlc/workspace.yml, emits collector values (open.* included).

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parseYaml } from "../utils/yaml.mjs";
import { error, out } from "../ui/index.mjs";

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
    const c = t?.collector;
    if (!c || c.kind !== "slack") continue;
    const where = `trigger ${t?.name ?? "?"}`;
    if (!t?.name) { problems.push(`${where}: name required`); continue; }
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
  // lists of scalars or mappings. Keys are ours (no quoting needed).
  const pad = "  ".repeat(indent);
  if (obj === null || obj === undefined) return "null";
  if (typeof obj === "boolean" || typeof obj === "number") return String(obj);
  if (typeof obj === "string") return obj;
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

export async function cmdTriggerRender(args, flags, argv) {
  let backend = flags.backend;
  const bi = (argv ?? []).findIndex((a) => a === "--backend");
  if (bi >= 0) backend = (argv ?? [])[bi + 1];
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
  if (typeof name === "string" && name.length > 42) {
    error("workspace name is 42 characters or fewer");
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

export async function cmdTrigger(args, flags, argv) {
  const sub = args[0] ?? "help";
  if (sub === "render") return cmdTriggerRender(args.slice(1), flags, argv);
  if (sub === "help") {
    out("Usage: adlc-cli trigger render --backend argo-events");
    return 0;
  }
  error(`Unknown trigger command: "${sub}"`);
  out("Usage: adlc-cli trigger render --backend argo-events");
  return 1;
}

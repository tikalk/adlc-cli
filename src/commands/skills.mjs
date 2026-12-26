// Skill lifecycle commands: add, upgrade, remove, status.
// These share imports and operate on the skill installation state.

import { writeFileSync, readFileSync, mkdirSync, existsSync, rmSync, copyFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { AGENTS, resolveNpxAgent, getAgent, getHookAgentConfig } from "../registry.mjs";
import { findInstalledSkills, detectAdlc, expandTilde } from "../source.mjs";
import { spawnNpxSync, resolveSkillsPackageSpec } from "../utils/spawn.mjs";
import { normalizePs1Scripts } from "../utils/encoding.mjs";
import { generateCommand, commandFilename, isGenerated, removeGeneratedCommands, assertSafeSkillName, resolveCommandPath } from "../convert.mjs";
import {
  installDispatcher,
  installHooks,
  removeHooks,
  fetchHooksManifest,
  fetchSkillsDeps,
  expandSkillSelection,
  readLocalHooksManifest,
  resolveHooks,
} from "../hooks.mjs";
import { writeAgent, writeSkillsSource, readSkillsSource } from "../utils/init-options.mjs";
import { describeSpawnError } from "../utils/spawn.mjs";
import {
  out,
  error,
  failure,
  item,
  section,
  panel,
  table,
  keyValue,
  style,
  tint,
  combine,
  sym,
  ACCENT,
} from "../ui/index.mjs";

// A step-list header for one agent. A panel is deliberately not used here:
// `npx` writes straight to the terminal, so a box would be torn apart by the
// interleaved child output. The items are printed one at a time as they
// happen, so the header is the only part a shared primitive can own.
function agentHeader(agent, agentKey) {
  section(`${agent.name} (${agentKey})`);
}

// `flags.agents` is always an array — an empty array is truthy, so the old
// `flags.agents || ALL_AGENTS` never fell back to "every agent" and the
// no-flag path silently did nothing.
const ALL_AGENTS = () => Object.keys(AGENTS).filter((key) => key !== "generic");

function targetAgents(flags) {
  if (flags.agents && flags.agents.length > 0) return flags.agents;
  return ALL_AGENTS();
}

// A marked skill ships no command file (ADR-507). Both marker spellings
// arrive as the string "true" after frontmatter quote-stripping, but the
// bare boolean is accepted too.
function isReferenceOnly(skill) {
  const marker = skill.frontmatter?.["reference-only"];
  return marker === true || marker === "true";
}

// ── add ────────────────────────────────────────────────────────────────
export async function cmdAdd(args, flags) {
  const source = args[0];
  if (!source) {
    error("source is required (e.g., tikalk/adlc-team-skills)");
    return 1;
  }

  const agents = flags.agents || [];
  if (agents.length === 0) {
    error("at least one -a <agent> is required");
    return 1;
  }

  const projectRoot = process.cwd();
  const isGlobal = flags.global || false;
  const noHooks = flags.noHooks || flags.noEvents || false; // --no-events is a deprecated alias
  const prefix = flags.prefix || null;
  const mode = flags.mode || null;
  const skillFilter = flags.skill || null;
  const npxYes = flags.yes || false;

  // Resolve the selective-install closure once (shared across agents).
  let selectedSkills = null;
  if (skillFilter && skillFilter !== "*") {
    selectedSkills = expandSkillSelection(await fetchSkillsDeps(source), skillFilter);
  }

  for (const agentKey of agents) {
    const agent = getAgent(agentKey);
    if (!agent) {
      error(`unknown agent "${agentKey}". Run 'adlc-cli agent list' to list supported agents.`);
      return 1;
    }

    agentHeader(agent, agentKey);

    const npxAgent = resolveNpxAgent(agentKey);
    // Version-aware spec: skills@latest defeats the stale _npx cache install
    // without revalidating (Windows kept 1.5.18 after 1.7.2 shipped — missing
    // UI like the "Select All" row); older Nodes get pinned skills@1.5.18,
    // the newest release that runs there. --yes skips npx's own install confirm.
    const npxArgs = ["--yes", resolveSkillsPackageSpec(), "add", source, "-a", npxAgent];
    if (isGlobal) npxArgs.push("-g");
    // Selective installs expand through .skills-deps.json closure: borrowers
    // pull their canonical homes (npx accepts repeated --skill flags).
    // No manifest or no match → the plain selection (fail-open).
    if (skillFilter) {
      if (skillFilter === "*") {
        npxArgs.push("--skill", "*");
      } else {
        for (const name of selectedSkills) npxArgs.push("--skill", name);
        if (selectedSkills.length > 1) {
          item(
            `--skill expanded via .skills-deps.json: ${selectedSkills.join(", ")}`,
            { glyph: sym.info, color: "gray" },
          );
        }
      }
    }
    if (flags.copy) npxArgs.push("--copy");
    if (npxYes) npxArgs.push("-y");

    item(combine("Running: ", tint(`npx ${npxArgs.join(" ")}`, "cyan")), {
      glyph: sym.arrow,
      color: "gray",
    });
    const result = spawnNpxSync(npxArgs, { stdio: "inherit", cwd: projectRoot });
    if (result.status !== 0) {
      if (result.error) {
        item(`could not run npx: ${result.error.message}`, { glyph: sym.failure, color: "red" });
      }
      item(`npx skills add failed for ${agentKey}`, { glyph: sym.failure, color: "red" });
      const spawnError = describeSpawnError(result);
      if (spawnError) item(`spawn error: ${spawnError}`, { glyph: sym.info, color: "gray" });
      failure(`skills add failed for ${agentKey}`);
      return result.status || 1;
    }

    const skillsDir = isGlobal ? agent.global_skills_dir : agent.skills_dir;
    if (!skillsDir) {
      item(`No skills directory for ${agentKey} — skipping command generation`, {
        glyph: sym.info,
        color: "yellow",
      });
      continue;
    }

    // Windows PowerShell 5.1 misreads BOM-less non-ASCII .ps1 as ANSI — normalize now.
    const bomFixed = normalizePs1Scripts(resolve(projectRoot, expandTilde(skillsDir)));
    if (bomFixed > 0) {
      item(`UTF-8 BOM added to ${bomFixed} .ps1 script(s) (Windows PowerShell 5.1 compat)`, {
        glyph: sym.info,
        color: "gray",
      });
    }

    const skills = await findInstalledSkills(skillsDir, projectRoot);
    const filtered = selectedSkills ? skills.filter((s) => selectedSkills.includes(s.name)) : skills;

    item(`Found ${filtered.length} skill(s) in ${skillsDir}`, { glyph: sym.success, color: "green" });

    const commandsDir = agent.commands_dir;
    if (!commandsDir) {
      // No command files for this agent — hooks below still install.
      item(
        agent.native_skill_commands
          ? `No command files for ${agentKey} — skills run as native commands`
          : `No commands directory for ${agentKey} — use --commands-dir`,
        { glyph: sym.info, color: agent.native_skill_commands ? "gray" : "yellow" },
      );
    }

    if (commandsDir) {
      const absCommandsDir = resolve(projectRoot, expandTilde(commandsDir));
      mkdirSync(absCommandsDir, { recursive: true });

      let generated = 0;
      let referenceSkipped = 0;
      let unsafeSkipped = 0;
      for (const skill of filtered) {
        if (isReferenceOnly(skill)) {
          referenceSkipped++;
          continue;
        }
        let filename;
        let filepath;
        try {
          assertSafeSkillName(skill.name, prefix);
          filename = commandFilename(skill, agent, { prefix });
          filepath = resolveCommandPath(absCommandsDir, filename);
        } catch (e) {
          unsafeSkipped++;
          item(`Skipped unsafe skill name "${skill.name}" (${e.message})`, { glyph: sym.failure, color: "red" });
          continue;
        }
        const content = generateCommand(skill, agent, { mode, prefix, source });
        writeFileSync(filepath, content, "utf-8");
        generated++;
      }
      item(`Generated ${generated} command file(s) in ${commandsDir}`, {
        glyph: sym.success,
        color: "green",
      });
      if (unsafeSkipped > 0) {
        item(`Skipped ${unsafeSkipped} unsafe skill name(s) (possible path traversal — nothing written)`, {
          glyph: sym.failure,
          color: "red",
        });
      }
      if (unsafeSkipped > 0) {
        // Fail closed: an unsafe third-party skill name means the install is
        // not trustworthy — report it as a hard failure so automation notices.
        failure(`skills add failed for ${agentKey}: ${unsafeSkipped} unsafe skill name(s) skipped`);
        return 1;
      }
      if (referenceSkipped > 0) {
        item(`Skipped ${referenceSkipped} reference-only skill(s) (no command file)`, {
          glyph: sym.info,
          color: "gray",
        });
      }
    }

    const agentHookConfig = getHookAgentConfig(agentKey);
    if (agentHookConfig && !noHooks) {
      const manifest = await fetchHooksManifest(source);
      if (manifest && manifest.hooks) {
        const targetHooksPath = join(projectRoot, ".hooks.json");
        const legacyHooksPath = join(projectRoot, ".events.json");
        // Persist the manifest to the project root so later commands
        // (update/remove) can re-resolve hooks without re-fetching.
        // Local sources: copy the file (preserves comments/ordering).
        // Remote sources: write the fetched manifest (resolve() on a
        // repo-id was never a valid path — the copy silently never ran).
        // Legacy `.events.json` sources copy to `.hooks.json` (canonical).
        const sourceHooksPath = resolve(source, ".hooks.json");
        const sourceLegacyPath = resolve(source, ".events.json");
        const sourceManifestPath =
          source !== "." && existsSync(sourceHooksPath)
            ? sourceHooksPath
            : source !== "." && existsSync(sourceLegacyPath)
              ? sourceLegacyPath
              : null;
        if (sourceManifestPath && !existsSync(targetHooksPath)) {
          copyFileSync(sourceManifestPath, targetHooksPath);
        }
        // Legacy `.events.json` in the project root still reads; `.hooks.json` wins.
        if (!existsSync(targetHooksPath) && existsSync(legacyHooksPath)) {
          copyFileSync(legacyHooksPath, targetHooksPath);
        }
        if (!existsSync(targetHooksPath)) {
          writeFileSync(targetHooksPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");
        }
        const resolvedHooks = resolveHooks(manifest, agentHookConfig, skills.map((s) => s.name));
        const hookCount = Object.keys(resolvedHooks).length;
        if (hookCount > 0) {
          const dispatcherPath = installDispatcher(projectRoot);
          item(`Installed dispatcher: ${dispatcherPath.replace(projectRoot + "/", "")}`, {
            glyph: sym.success,
            color: "green",
          });
          const skillsDir2 = isGlobal ? agent.global_skills_dir : agent.skills_dir;
          const hookResult = installHooks(agentKey, projectRoot, resolvedHooks, skillsDir2);
          if (hookResult) {
            const tag = hookResult.merged ? " (merged)" : " (created)";
            const errTag = hookResult.error ? ` [${hookResult.error}]` : "";
            item(`Hook config: ${hookResult.path}${tag}${errTag}`, {
              glyph: sym.success,
              color: "green",
            });
            item(`Hooks: ${hookCount} (${Object.keys(resolvedHooks).join(", ")})`, {
              glyph: sym.success,
              color: "green",
            });
            if (agentHookConfig.trust_note) {
              item(agentHookConfig.trust_note, { glyph: sym.info, color: "yellow" });
            }
          }
        } else {
          // Strip hooks a previous install wired for skills no longer installed.
          installHooks(agentKey, projectRoot, resolvedHooks, isGlobal ? agent.global_skills_dir : agent.skills_dir);
          item(`Hooks: none applicable for ${agentKey} in .hooks.json`, {
            glyph: sym.info,
            color: "yellow",
          });
        }
      } else {
        item(`Hooks: skipped (no .hooks.json found in source)`, {
          glyph: sym.info,
          color: "gray",
        });
      }
    }
  }

  out("");
  // Persist agent + source to init-options.json (merge, preserve existing)
  for (const agentKey of agents) {
    writeAgent(agentKey);
  }
  writeSkillsSource(source);
  return 0;
}

// ── upgrade ────────────────────────────────────────────────────────────
export async function cmdUpdate(args, flags) {
  const projectRoot = process.cwd();
  const agents = targetAgents(flags);
  const prefix = flags.prefix || null;
  const mode = flags.mode || null;
  const isGlobal = flags.global || false;

  if (flags.pull) {
    const lockPath = join(projectRoot, "skills-lock.json");
    let pullSource = null;
    if (existsSync(lockPath)) {
      try {
        const lock = JSON.parse(readFileSync(lockPath, "utf-8"));
        const skillNames = flags.skill && flags.skill !== "*" ? [flags.skill] : Object.keys(lock.skills || {});
        for (const name of skillNames) {
          const entry = lock.skills?.[name];
          if (entry?.source && !pullSource) pullSource = entry.source;
        }
      } catch {}
    }
    // Fallback: read from init-options.json
    if (!pullSource) {
      pullSource = readSkillsSource();
    }
    if (!pullSource) {
      error("--pull requires skills-lock.json with source info (run 'add' first)");
      return 1;
    }
    // Resolve the selective-install closure once (shared across agents).
    let pullSelected = null;
    if (flags.skill && flags.skill !== "*") {
      pullSelected = expandSkillSelection(await fetchSkillsDeps(pullSource), flags.skill);
    }
    for (const agentKey of agents) {
      const npxAgent = resolveNpxAgent(agentKey);
      const npxArgs = ["--yes", resolveSkillsPackageSpec(), "add", pullSource, "-a", npxAgent, "--copy"];
      if (pullSelected) {
        for (const name of pullSelected) npxArgs.push("-s", name);
      }
      npxArgs.push("-y");
      out("");
      out(combine(style("▸", ACCENT), ' ', style(`Pulling latest skills for ${agentKey}`, "bold")));
      item(`npx ${npxArgs.join(" ")}`, { glyph: sym.arrow, color: "gray" });
      const result = spawnNpxSync(npxArgs, { stdio: "inherit", cwd: projectRoot });
      if (result.status !== 0) {
        if (result.error) {
          item(`could not run npx: ${result.error.message}`, { glyph: sym.failure, color: "red" });
        }
        item(`npx skills add failed for ${agentKey}`, { glyph: sym.failure, color: "red" });
        const spawnError = describeSpawnError(result);
        if (spawnError) item(`spawn error: ${spawnError}`, { glyph: sym.info, color: "gray" });
        failure(`skills pull failed for ${agentKey}`);
        return result.status || 1;
      }
    }
  }

  for (const agentKey of agents) {
    const agent = getAgent(agentKey);
    if (!agent) continue;

    const skillsDir = isGlobal ? agent.global_skills_dir : agent.skills_dir;
    if (!skillsDir) continue;

    // Re-copied skills come from upstream without BOMs — re-normalize every update.
    normalizePs1Scripts(resolve(projectRoot, expandTilde(skillsDir)));

    const skills = await findInstalledSkills(skillsDir, projectRoot);
    if (skills.length === 0) continue;

    const commandsDir = agent.commands_dir;
    let updated = 0;
    let skipped = 0;
    let unsafeSkipped = 0;

    if (commandsDir) {
      const absCommandsDir = resolve(projectRoot, expandTilde(commandsDir));
      mkdirSync(absCommandsDir, { recursive: true });

      for (const skill of skills) {
        let filename;
        let filepath;
        try {
          assertSafeSkillName(skill.name, prefix);
          filename = commandFilename(skill, agent, { prefix });
          filepath = resolveCommandPath(absCommandsDir, filename);
        } catch (e) {
          unsafeSkipped++;
          item(`Skipped unsafe skill name "${skill.name}" (${e.message})`, { glyph: sym.failure, color: "red" });
          continue;
        }
        if (isReferenceOnly(skill)) {
          if (!existsSync(filepath)) continue; // nothing to clean up — not a skip
          if (isGenerated(readFileSync(filepath, "utf-8"))) {
            rmSync(filepath);
            updated++;
          } else {
            skipped++;
          }
          continue;
        }

        if (existsSync(filepath)) {
          const existing = readFileSync(filepath, "utf-8");
          if (isGenerated(existing)) {
            const content = generateCommand(skill, agent, { mode, prefix, source: "upgrade" });
            writeFileSync(filepath, content, "utf-8");
            updated++;
          } else {
            skipped++;
          }
        } else {
          const content = generateCommand(skill, agent, { mode, prefix, source: "upgrade" });
          writeFileSync(filepath, content, "utf-8");
          updated++;
        }
      }
    }

    out("");
    out(combine(style("▸", ACCENT), ' ', style(`${agent.name} (${agentKey})`, "bold")));
    item(`${updated} updated, ${skipped} user-modified (skipped)`, {
      glyph: sym.success,
      color: "green",
    });
    if (unsafeSkipped > 0) {
      item(`Skipped ${unsafeSkipped} unsafe skill name(s) (possible path traversal — nothing written)`, {
        glyph: sym.failure,
        color: "red",
      });
      failure(`skills update failed for ${agentKey}: ${unsafeSkipped} unsafe skill name(s) skipped`);
      return 1;
    }

    const agentHookConfig = getHookAgentConfig(agentKey);
    if (agentHookConfig) {
      const localManifest = readLocalHooksManifest(projectRoot);
      if (localManifest && localManifest.hooks) {
        const resolvedHooks = resolveHooks(localManifest, agentHookConfig, skills.map((s) => s.name));
        const hookCount = Object.keys(resolvedHooks).length;
        const skillsDir2 = isGlobal ? agent.global_skills_dir : agent.skills_dir;
        if (hookCount > 0) installDispatcher(projectRoot);
        // Zero resolved hooks strips stale entries for skills no longer installed.
        installHooks(agentKey, projectRoot, resolvedHooks, skillsDir2);
        item(`hooks re-generated (${hookCount})`, { glyph: sym.success, color: "green" });
      }
    }
  }

  return 0;
}

// ── remove ─────────────────────────────────────────────────────────────
// Undoes everything `add` wrote: skill files (via `npx skills remove`, which
// also updates skills-lock.json), generated commands, hook config, the
// dispatcher and the hooks manifest (adlc-cli#144). With --skill <name>, only
// that skill goes; hooks are re-resolved for the skills that remain.
export async function cmdRemove(args, flags) {
  const projectRoot = process.cwd();
  const agents = targetAgents(flags);
  const isGlobal = flags.global || false;
  const oneSkill = flags.skill && flags.skill !== "*" ? flags.skill : null;
  if (oneSkill) assertSafeSkillName(oneSkill, flags.prefix || null);

  for (const agentKey of agents) {
    const agent = getAgent(agentKey);
    if (!agent) continue;
    const skillsDir = isGlobal ? agent.global_skills_dir : agent.skills_dir;
    const installed = skillsDir ? await findInstalledSkills(skillsDir, projectRoot) : [];

    out("");
    out(combine(style("▸", ACCENT), ' ', style(`${agent.name} (${agentKey})`, "bold")));

    // 1. Skill files.
    if (installed.length > 0 && (!oneSkill || installed.some((s) => s.name === oneSkill))) {
      const npxArgs = ["--yes", resolveSkillsPackageSpec(), "remove", "-a", resolveNpxAgent(agentKey)];
      // `skills remove -s '*'` matches nothing — name each skill explicitly.
      for (const name of oneSkill ? [oneSkill] : installed.map((s) => s.name)) npxArgs.push("-s", name);
      if (isGlobal) npxArgs.push("-g");
      npxArgs.push("-y");
      item(`npx ${npxArgs.join(" ")}`, { glyph: sym.arrow, color: "gray" });
      const result = spawnNpxSync(npxArgs, { stdio: "inherit", cwd: projectRoot });
      if (result.status !== 0) {
        item(`npx skills remove failed for ${agentKey}`, { glyph: sym.failure, color: "red" });
        const spawnError = describeSpawnError(result);
        if (spawnError) item(`spawn error: ${spawnError}`, { glyph: sym.info, color: "gray" });
        failure(`skills remove failed for ${agentKey}`);
        return result.status || 1;
      }
      // skills@1.5.18 (the Node <22.20 pin) reports success but leaves the
      // copied skill dirs and lock entries — finish the job deterministically.
      const names = oneSkill ? [oneSkill] : installed.map((s) => s.name);
      const leftover = purgeSkills(projectRoot, skillsDir, names, isGlobal);
      if (leftover > 0) item(`removed ${leftover} leftover skill dir(s)`, { glyph: sym.success, color: "green" });
    }

    // 2. Generated command files (user-edited ones are kept).
    let removed = 0;
    for (const dir of [agent.commands_dir, agent.legacy_commands_dir]) {
      if (!dir) continue;
      const absDir = resolve(projectRoot, expandTilde(dir));
      if (oneSkill) {
        const skill = installed.find((s) => s.name === oneSkill) || { name: oneSkill, frontmatter: {} };
        let filepath;
        try {
          filepath = resolveCommandPath(absDir, commandFilename(skill, agent, { prefix: flags.prefix || null }));
        } catch {
          continue;
        }
        if (existsSync(filepath) && isGenerated(readFileSync(filepath, "utf-8"))) {
          rmSync(filepath);
          removed++;
        }
      } else {
        removed += removeGeneratedCommands(absDir);
      }
    }
    if (removed > 0) item(`removed ${removed} command file(s)`, { glyph: sym.success, color: "green" });

    // 3. Hook config.
    if (!getHookAgentConfig(agentKey)) continue;
    if (oneSkill) {
      const manifest = readLocalHooksManifest(projectRoot);
      if (manifest) {
        const remaining = installed.map((s) => s.name).filter((n) => n !== oneSkill);
        const resolvedHooks = resolveHooks(manifest, getHookAgentConfig(agentKey), remaining);
        installHooks(agentKey, projectRoot, resolvedHooks, skillsDir);
        item(`hooks re-generated (${Object.keys(resolvedHooks).length})`, { glyph: sym.success, color: "green" });
      }
      continue;
    }
    const hookResult = removeHooks(agentKey, projectRoot);
    if (hookResult) {
      if (hookResult.action === "deleted") {
        const path = join(projectRoot, hookResult.path);
        if (existsSync(path)) rmSync(path);
        const parent = dirname(path);
        if (parent !== projectRoot && existsSync(parent) && readdirSync(parent).length === 0) rmSync(parent, { recursive: true });
        item(`removed hook config ${hookResult.path}`, { glyph: sym.success, color: "green" });
      } else if (hookResult.action === "cleaned") {
        item(`cleaned hook entries from ${hookResult.path}`, {
          glyph: sym.success,
          color: "green",
        });
      } else if (hookResult.action === "manual") {
        item(`hook config merged into ${hookResult.path} — remove manually`, {
          glyph: sym.info,
          color: "yellow",
        });
      }
    }
  }

  tidyEmptySkillState(projectRoot, agents, isGlobal);

  // Shared files go only on a full remove — other skills may still use them.
  if (oneSkill) return 0;

  const dispatcherPath = join(projectRoot, ".agents", "dispatcher.mjs");
  if (existsSync(dispatcherPath)) {
    rmSync(dispatcherPath);
    out("");
    item(`Removed dispatcher: .agents/dispatcher.mjs`, { glyph: sym.success, color: "green" });
  }
  const agentsDir = join(projectRoot, ".agents");
  if (existsSync(agentsDir) && readdirSync(agentsDir).length === 0) rmSync(agentsDir, { recursive: true });

  const hooksPath = join(projectRoot, ".hooks.json");
  if (existsSync(hooksPath)) {
    rmSync(hooksPath);
    item(`Removed .hooks.json`, { glyph: sym.success, color: "green" });
  }
  // Legacy manifest: still cleaned up on remove when present.
  const legacyManifestPath = join(projectRoot, ".events.json");
  if (existsSync(legacyManifestPath)) {
    rmSync(legacyManifestPath);
    item(`Removed .events.json`, { glyph: sym.success, color: "green" });
  }

  return 0;
}

function purgeSkills(projectRoot, skillsDir, names, isGlobal) {
  let removed = 0;
  const absSkills = resolve(projectRoot, expandTilde(skillsDir));
  for (const name of names) {
    try {
      assertSafeSkillName(name, null);
    } catch {
      continue;
    }
    const dir = join(absSkills, name);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
      removed++;
    }
  }
  if (isGlobal) return removed;
  const lockPath = join(projectRoot, "skills-lock.json");
  if (existsSync(lockPath)) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf-8"));
      if (lock.skills && names.some((n) => n in lock.skills)) {
        for (const n of names) delete lock.skills[n];
        writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n", "utf-8");
      }
    } catch {}
  }
  return removed;
}

// `npx skills remove` leaves an empty skills dir and a lock with no skills.
function tidyEmptySkillState(projectRoot, agents, isGlobal) {
  if (isGlobal) return;
  for (const agentKey of agents) {
    const dir = getAgent(agentKey)?.skills_dir;
    if (!dir) continue;
    const abs = resolve(projectRoot, dir);
    if (existsSync(abs) && readdirSync(abs).length === 0) rmSync(abs, { recursive: true });
  }
  const lockPath = join(projectRoot, "skills-lock.json");
  if (existsSync(lockPath)) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf-8"));
      if (!lock.skills || Object.keys(lock.skills).length === 0) {
        rmSync(lockPath);
        item(`Removed empty skills-lock.json`, { glyph: sym.success, color: "green" });
      }
    } catch {}
  }
}

// ── status ─────────────────────────────────────────────────────────────
export async function cmdStatus(args, flags) {
  const projectRoot = process.cwd();
  const agents = targetAgents(flags);
  const isGlobal = flags.global || false;

  const dispatcherInstalled = existsSync(join(projectRoot, ".agents", "dispatcher.mjs"));

  out("");
  out(
    panel({
      title: "Project",
      lines: [
        keyValue([
          ["Project:", projectRoot],
          ["ADLC:", detectAdlc(projectRoot) ? "detected" : "not detected"],
          ["Dispatcher:", dispatcherInstalled ? "installed" : "not installed"],
        ]),
      ],
    }),
  );

  const rows = [];
  for (const agentKey of agents) {
    const agent = getAgent(agentKey);
    if (!agent) continue;

    const skillsDir = isGlobal ? agent.global_skills_dir : agent.skills_dir;
    const commandsDir = agent.commands_dir;

    const skills = skillsDir ? await findInstalledSkills(skillsDir, projectRoot) : [];
    const absCommandsDir = commandsDir ? resolve(projectRoot, expandTilde(commandsDir)) : null;

    let commandCount = 0;
    let generatedCount = 0;
    if (absCommandsDir && existsSync(absCommandsDir)) {
      for (const entry of readdirSync(absCommandsDir)) {
        const filepath = join(absCommandsDir, entry);
        if (statSync(filepath).isFile()) {
          commandCount++;
          if (isGenerated(readFileSync(filepath, "utf-8"))) generatedCount++;
        }
      }
    }

    const agentHookConfig = getHookAgentConfig(agentKey);
    let hookStatus = "n/a";
    if (agentHookConfig) {
      const configPath = join(projectRoot, agentHookConfig.config_file);
      hookStatus = existsSync(configPath) ? "installed" : "eligible";
    }

    rows.push([
      tint(agent.name, ACCENT),
      String(skills.length),
      String(commandCount),
      `${generatedCount} generated`,
      hookStatus,
    ]);
  }

  out("");
  out(
    table({
      title: "Installed skills",
      columns: [
        { header: "Agent", style: ACCENT },
        { header: "Skills", justify: "right" },
        { header: "Commands", justify: "right" },
        { header: "Generated", optional: true },
        { header: "Hooks" },
      ],
      rows,
    }),
  );
  out("");

  return 0;
}

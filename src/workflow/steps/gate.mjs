// Gate step — interactive human review gate.
// Ported from upstream spec-kit step/gate/__init__.py @ adbd62a.
// Non-TTY (CI, pipes) pauses for later resume; interactive prompts with a
// boxed chooser. verdict_input binds a workflow input as the headless choice.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { StepBase, StepResult, StepStatus, typeName } from "../base.mjs";
import { evaluateExpression } from "../expressions.mjs";
import {
  CONTROL_CHARS,
  PERMANENT_UNAVAILABLE,
  autoPassChoice,
  buildGateManifest,
  currentHeadSha,
  renderGateMessage,
  runTargetBranch,
  safeMrLink,
  uncommittedRecords,
  validateGateContext,
} from "../gate-context.mjs";
import { readGatePayload, withGatePayload } from "../gate-payload.mjs";
import { out, panel, style, tint, combine, sanitize, sanitizeLines, sym, ACCENT } from "../../ui/index.mjs";

export class GateStep extends StepBase {
  static typeKey = "gate";

  // Maximum number of show_file lines rendered at the prompt.
  static MAX_SHOW_FILE_LINES = 200;

  async execute(config, context) {
    // Python get(key, default) substitutes only for an ABSENT key — an
    // explicit null must survive to the guards below and fail loudly
    // (upstream comment: a bare ``on_reject:`` yields None and must not
    // silently walk past the review). `??` would wrongly default nulls.
    const has = (k, d) => (k in config ? config[k] : d);

    let message = has("message", "Review required.");
    if (typeof message === "string" && message.includes("{{")) {
      message = evaluateExpression(message, context);
    }

    const options = has("options", ["approve", "reject"]);
    const onReject = has("on_reject", "abort");
    const hasVerdictInput = "verdict_input" in config;
    const verdictInput = config.verdict_input;

    // Fail loudly on malformed config (engine does not auto-validate before execute).
    if (!Array.isArray(options) || options.length === 0 || !options.every((o) => typeof o === "string")) {
      return new StepResult({
        status: StepStatus.FAILED,
        error: `Gate step ${rid(config)}: 'options' must be a non-empty list of strings, got ${typeName(options)}.`,
        output: { message, options, on_reject: onReject, choice: null },
      });
    }
    if (!["abort", "skip", "retry"].includes(onReject)) {
      return new StepResult({
        status: StepStatus.FAILED,
        error: `Gate step ${rid(config)}: 'on_reject' must be 'abort', 'skip', or 'retry', got ${JSON.stringify(onReject)}.`,
        output: { message, options, on_reject: onReject, choice: null },
      });
    }
    if (hasVerdictInput && (typeof verdictInput !== "string" || verdictInput === "")) {
      return new StepResult({
        status: StepStatus.FAILED,
        error: `Gate step ${rid(config)}: 'verdict_input' must be a non-empty string.`,
      });
    }
    // answer_* inputs belong to question pauses, never to gates
    // (adlc-workspace#148) — fail loudly at execute time too.
    if (hasVerdictInput && typeof verdictInput === "string" && verdictInput.startsWith("answer_")) {
      return new StepResult({
        status: StepStatus.FAILED,
        error: `Gate step ${rid(config)}: 'verdict_input' must not be an answer_* input (reserved for question pauses).`,
      });
    }
    // Gates never read answer_* resume inputs (adlc-workspace#148).
    if (typeof config.id === "string" && config.id !== "" && typeof context.inputs?.[`answer_${config.id}`] === "string") {
      return new StepResult({
        status: StepStatus.FAILED,
        error: `Gate step ${rid(config)}: gates never read answer_* inputs.`,
      });
    }
    if ("context" in config) {
      const contextErrors = validateGateContext(config, rid(config));
      if (contextErrors.length > 0) {
        return new StepResult({ status: StepStatus.FAILED, error: contextErrors.join(" ") });
      }
    }
    if (hasVerdictInput && context.insideFanOut) {
      return new StepResult({
        status: StepStatus.FAILED,
        error: `Gate step ${rid(config)}: 'verdict_input' is not supported inside fan-out templates.`,
      });
    }

    let showFile = "show_file" in config ? config.show_file : undefined;
    if (typeof showFile === "string" && showFile.includes("{{")) {
      showFile = evaluateExpression(showFile, context);
    }
    if (showFile !== null && showFile !== undefined) {
      showFile = String(showFile);
    }

    // Agent-composed payload (ADR-515, adlc-workspace#164): rendered under
    // the message's first line so the approver sees what is being approved.
    // `payload: true` makes a missing file visible; a broken file always is.
    // The approval covers what was shown: the paused output keeps a
    // fingerprint of the rendered message, and an approval given after the
    // payload changed re-pauses with the new content (like a moved head).
    let gatePayload = null;
    let gatePayloadSha = null;
    if (typeof message === "string") {
      const base = message;
      const rendered = withGatePayload(message, readGatePayload(context.projectRoot, context.runId, config.id), config.payload === true);
      message = rendered.message;
      gatePayload = rendered.payload;
      // The rendered message is capped, so the fingerprint also covers the
      // full validated payload: a change past the cut is still a change.
      if (message !== base) {
        gatePayloadSha = createHash("sha256").update(`${message}\n\u0000\n${JSON.stringify(gatePayload ?? null)}`).digest("hex");
      }
    }
    const previousRun = context.steps?.[config.id];
    const shownPayloadSha = previousRun?.status === StepStatus.PAUSED ? (previousRun.output?.gate_payload_sha ?? null) : null;
    const payloadChanged = previousRun?.status === StepStatus.PAUSED && shownPayloadSha !== gatePayloadSha;

    const output = {
      message,
      ...(gatePayload ? { gate_payload: gatePayload } : {}),
      ...(gatePayloadSha ? { gate_payload_sha: gatePayloadSha } : {}),
      options,
      on_reject: onReject,
      show_file: showFile,
      choice: null,
    };

    // Decision manifest (ADR-391-amendment-gate-decision-context): only a
    // gate that declares `context` gets one — a gate without it keeps its
    // static message and output shape exactly. When this gate paused with a
    // manifest and HEAD has not moved since, that manifest is what the
    // approver saw and is reused verbatim; otherwise a fresh one is built.
    let manifest = null;
    let shownManifest = null;
    let shownUnavailableKind = null;
    let unavailableReason = null;
    let unavailableKind = null;
    // True only when this execution built the list itself and found nothing
    // in it; never for a reused paused manifest or an unavailable list.
    let builtEmpty = false;
    if ("context" in config) {
      // The list comes from git history, so drafts not committed yet could
      // never be shown, and an approval would not cover them: halt instead
      // of pausing (ADR-391-amendment-3 §7).
      const dirty = uncommittedRecords(context.projectRoot, config.context.records);
      if (dirty.length > 0) {
        return new StepResult({
          status: StepStatus.FAILED,
          output,
          error: `Gate step ${rid(config)}: uncommitted drafts: ${dirty.map((p) => p.replace(CONTROL_CHARS, "")).join(", ")} — commit them before the gate.`,
        });
      }
      const previous = context.steps?.[config.id];
      shownManifest = pausedManifest(previous);
      shownUnavailableKind = shownManifest === null ? pausedUnavailableKind(previous) : null;
      if (shownManifest && !payloadChanged && currentHeadSha(context.projectRoot) === shownManifest.head_sha) {
        manifest = shownManifest;
      } else {
        const built = buildGateManifest({
          records: config.context.records,
          projectRoot: context.projectRoot,
          lastApprovedSha: context.gateRun?.lastApprovedSha ?? null,
          runStartSha: context.gateRun?.runStartSha ?? null,
          targetBranch: runTargetBranch({ inputs: context.inputs }),
        });
        unavailableReason = built.unavailable;
        unavailableKind = built.unavailable ? built.unavailable_kind : null;
        builtEmpty = built.unavailable === null && built.no_changes === true;
        const mrLink = gateMrLink(config.context, context);
        manifest = {
          message: renderGateMessage(message, built, mrLink),
          decisions: built.decisions,
          since_sha: built.since_sha,
          no_changes: built.no_changes,
          truncated_count: built.truncated_count,
          head_sha: built.head_sha,
          // Persisted in the paused output: what the approver was shown (T2).
          ...(unavailableReason ? { unavailable_reason: unavailableReason, unavailable_kind: unavailableKind } : {}),
          ...(mrLink ? { mr_link: mrLink } : {}),
        };
      }
      Object.assign(output, manifest);
    }

    let choice = null;
    let boundVerdictInput = null;
    if (verdictInput !== null && verdictInput !== undefined) {
      const value = context.inputs[verdictInput];
      if (value !== null && value !== undefined && value !== "") {
        if (typeof value !== "string") {
          return new StepResult({
            status: StepStatus.FAILED,
            output,
            error: `Gate step ${rid(config)}: verdict input ${JSON.stringify(verdictInput)} must be a string, got ${typeName(value)}.`,
          });
        }
        choice = options.find((option) => option.toLowerCase() === value.toLowerCase()) ?? null;
        if (choice === null || choice === undefined) {
          return new StepResult({
            status: StepStatus.FAILED,
            output,
            error: `Gate step ${rid(config)}: verdict input ${JSON.stringify(verdictInput)} value ${JSON.stringify(value)} does not match any configured option.`,
          });
        }
        boundVerdictInput = verdictInput;
      }
    }


    // Nothing to approve (`context.on_empty: pass`, opt-in): the list was
    // built just now, at this HEAD, and holds no new or changed record, so
    // there is nothing a person could decide on — complete instead of asking.
    // Never taken when the list could not be built (that still pauses), when
    // this gate already paused with a list (a person was shown something: the
    // head-moved halt and the re-pause below still apply), or when a
    // rejection was given (a "no" is always honoured). No approved_sha is
    // pinned: nobody approved anything, and the next gate's list is the same
    // with or without it.
    if (
      builtEmpty &&
      shownManifest === null &&
      config.context.on_empty === "pass" &&
      !isRejection(choice ?? "") &&
      autoPassChoice(options) !== null
    ) {
      output.choice = autoPassChoice(options);
      output.auto_passed = true;
      output.auto_pass_reason = "nothing to approve";
      return new StepResult({ status: StepStatus.COMPLETED, output });
    }

    // A context gate's headless approval covers exactly the manifest shown at
    // its pause. With no shown manifest (verdict preset or shared with an
    // earlier gate, or the pause had no list), clear the verdict and pause
    // with the fresh manifest so the approver decides on what is actually
    // there (ADR-422: gates halt). A moved head is handled separately below
    // (ADR-391-amendment-3 §4): it halts rather than landing here.
    // Exception (S1, T2): the pause said "Decision list unavailable" for a
    // permanent, structural reason (not-a-git-repo / no-target-branch) and
    // the fresh build reports the identical kind — there is nothing more to
    // show, so the approval stands "without list" (no approved_sha; audited
    // by the engine) instead of deadlocking such projects. A transient
    // failure (`error`) or a changed kind fails closed: re-pause.
    // Caveat (S4): a context gate inside an if/loop body whose earlier step
    // commits on every re-run cannot be approved headlessly — each resume
    // re-runs that step, HEAD moves, and the gate re-pauses (livelock).
    const withoutList =
      shownUnavailableKind !== null &&
      unavailableReason !== null &&
      shownUnavailableKind === unavailableKind &&
      PERMANENT_UNAVAILABLE.includes(unavailableKind);
    // An approval answering a pause whose list was built at a head that is no
    // longer HEAD halts instead of re-pausing: nothing in the run commits
    // while it waits, so something outside it moved the branch, and a person
    // must look (ADR-391-amendment-3 §4, ADR-422; supersedes amendment-2 §7
    // for gates answered after their pause). A rejection is still honoured.
    // HEAD unknown (git could not answer) is transient: fall through and
    // re-pause, fail-closed, as before.
    const headNow = shownManifest !== null ? currentHeadSha(context.projectRoot) : null;
    if (
      "context" in config &&
      boundVerdictInput !== null &&
      headNow !== null &&
      headNow !== shownManifest.head_sha &&
      !isRejection(choice)
    ) {
      context.inputs[boundVerdictInput] = "";
      return new StepResult({
        status: StepStatus.FAILED,
        output,
        error: `Gate step ${rid(config)}: head moved since the gate paused (shown ${shortSha(shownManifest.head_sha)}, now ${shortSha(headNow)}); verdict not applied.`,
      });
    }
    // After the moved-HEAD halt, which takes priority: an approval answering
    // a pause whose payload differs from the current one did not see this
    // content, so clear it and pause again with what is there now. A
    // rejection is still honoured.
    if (payloadChanged && boundVerdictInput !== null && !isRejection(choice)) {
      context.inputs[boundVerdictInput] = "";
      output.payload_changed = true;
      return new StepResult({ status: StepStatus.PAUSED, output });
    }
    if (
      "context" in config &&
      boundVerdictInput !== null &&
      manifest !== shownManifest &&
      !withoutList &&
      !isRejection(choice)
    ) {
      context.inputs[boundVerdictInput] = "";
      return new StepResult({ status: StepStatus.PAUSED, output });
    }

    // A verdict that came in through the run's inputs (a relay such as the
    // agentic-container runtime) records who gave it, from ADLC_ANSWERED_BY:
    // a plain id only (adlc-workspace#66, the end-of-run summary).
    const fromInput = choice !== null && choice !== undefined;
    if (choice === null || choice === undefined) {
      // Non-interactive: pause for later resume (the file is not read here).
      if (!process.stdin.isTTY) {
        return new StepResult({ status: StepStatus.PAUSED, output });
      }

      // Interactive: prompt the user; show_file contents are folded into the
      // displayed message so the operator can review before choosing.
      try {
        choice = await GateStep.prompt(
          GateStep.composePrompt(output.message, showFile),
          options,
        );
      } catch (err) {
        if (err?.code === "GATE_INTERRUPTED") {
          output.interrupted = true;
          return new StepResult({ status: StepStatus.PAUSED, output });
        }
        throw err;
      }
    }
    output.choice = choice;
    const answeredBy = (process.env.ADLC_ANSWERED_BY ?? "").trim();
    // Only for a verdict supplied in this run/resume call: a verdict kept from
    // an earlier call was not given by whoever resumed the run now.
    // And only for the gate that asked: this gate was paused before this call
    // (a verdict preset at the start, or one a second gate shares, was not an
    // answer to this gate). A plain id, never starting with "@".
    const suppliedNow = boundVerdictInput !== null && (context.suppliedInputs ?? []).includes(boundVerdictInput);
    const askedBefore = context.steps?.[config.id]?.status === StepStatus.PAUSED;
    if (fromInput && suppliedNow && askedBefore && /^[A-Za-z0-9._-][A-Za-z0-9._@-]{0,63}$/.test(answeredBy)) {
      output.answered_by = answeredBy;
    }

    // Match rejection case-insensitively, agreeing with validate().
    if (isRejection(choice)) {
      if (onReject === "abort") {
        output.aborted = true;
        return new StepResult({
          status: StepStatus.FAILED,
          output,
          error: `Gate rejected by user at step ${rid(config)}`,
        });
      }
      if (onReject === "retry") {
        // Pause so the next resume re-executes this gate.
        if (boundVerdictInput !== null) {
          context.inputs[boundVerdictInput] = "";
        }
        return new StepResult({ status: StepStatus.PAUSED, output });
      }
      // on_reject === "skip" → completed, downstream steps decide.
      return new StepResult({ status: StepStatus.COMPLETED, output });
    }

    // Approval pins the HEAD the shown manifest was built at, so the next
    // context gate in this run lists only records changed after it
    // (`since: last_approved`); the engine records it as last_approved_sha.
    if (manifest && manifest.head_sha) {
      output.approved_sha = manifest.head_sha;
    } else if (withoutList && boundVerdictInput !== null) {
      output.without_list = true;
      output.unavailable_reason = unavailableReason;
      output.unavailable_kind = unavailableKind;
    }
    return new StepResult({ status: StepStatus.COMPLETED, output });
  }

  static composePrompt(message, showFile) {
    const text = String(message);
    if (!showFile) return text;
    const header = `${String(showFile).replace(CONTROL_CHARS, "")}:`;
    const body = [header, ...GateStep.readShowFile(showFile).map((line) => `  ${line}`)].join("\n");
    return `${text}\n\n${body}`;
  }

  static async prompt(message, options, { input = process.stdin, output = process.stdout } = {}) {
    const lines = sanitizeLines(message);
    lines.push("");
    // combine(), not a template literal: a template literal would drop the
    // SafeString tag, and panel()'s asText() would then strip the ESC byte
    // and leave a literal "[36m" visible in the prompt.
    options.forEach((opt, i) => lines.push(combine(style(`[${i + 1}]`, ACCENT), " ", sanitize(opt))));
    const writeLine = (line = "") => {
      if (output === process.stdout) out(line);
      else output.write(`${String(line)}\n`);
    };
    writeLine("");
    writeLine(panel({ title: "Gate", lines }));

    const rl = createInterface({ input, output });
    const askOnce = () =>
      new Promise((resolveP) => {
        let settled = false;
        const done = (v) => {
          if (!settled) {
            settled = true;
            resolveP(v);
          }
        };
        rl.question(`  ${style("Choose", ACCENT)} ${tint(`[1-${options.length}]`, "gray")}: `, (answer) =>
          done({ kind: "answer", answer }),
        );
        // Ctrl-C is not a gate verdict — pause instead of approving or
        // rejecting (upstream #4529).
        rl.on("SIGINT", () => done({ kind: "sigint" }));
        // EOF (stdin closed): fall back to a declared reject/abort option so
        // an unanswered review never silently approves when reject is not last
        // (upstream #4529).
        rl.on("close", () => done({ kind: "eof" }));
      });

    try {
      while (true) {
        const event = await askOnce();
        if (event.kind === "sigint") {
          writeLine("");
          const err = new Error("Gate prompt interrupted (SIGINT).");
          err.code = "GATE_INTERRUPTED";
          throw err;
        }
        if (event.kind === "eof") {
          writeLine("");
          return options.find((o) => isRejection(o)) ?? options[options.length - 1];
        }
        const raw = event.answer.trim();
        if (/^\d+$/.test(raw) && 1 <= parseInt(raw, 10) && parseInt(raw, 10) <= options.length) {
          return options[parseInt(raw, 10) - 1];
        }
        const lower = raw.toLowerCase();
        if (options.some((o) => o.toLowerCase() === lower)) {
          return options.find((o) => o.toLowerCase() === lower);
        }
        writeLine(combine('  ', style(sym.failure, "red"), ' ', tint(`Invalid choice. Enter 1-${options.length} or an option name.`, "gray")));
      }
    } finally {
      rl.close();
    }
  }

  static readShowFile(showFile) {
    const lines = [];
    let truncated = false;
    try {
      const content = readFileSync(showFile, "utf-8");
      for (const line of content.split("\n")) {
        if (lines.length >= GateStep.MAX_SHOW_FILE_LINES) {
          truncated = true;
          break;
        }
        lines.push(line.replace(/\r?\n$/, "").replace(CONTROL_CHARS, ""));
      }
    } catch (exc) {
      return [`(could not read file: ${String(exc.message ?? exc).replace(CONTROL_CHARS, "")})`];
    }
    if (lines.length === 0 && !truncated) return ["(file is empty)"];
    if (truncated) {
      lines.push(`… (output truncated at ${GateStep.MAX_SHOW_FILE_LINES} lines)`);
    }
    return lines;
  }

  validate(config) {
    const errors = super.validate(config);
    if (!("message" in config)) {
      errors.push(`Gate step ${rid(config)} is missing 'message' field.`);
    }
    const options = config.options ?? ["approve", "reject"];
    if (!Array.isArray(options) || options.length === 0) {
      errors.push(`Gate step ${rid(config)}: 'options' must be a non-empty list.`);
    } else if (!options.every((o) => typeof o === "string")) {
      errors.push(`Gate step ${rid(config)}: all options must be strings.`);
    }
    const onReject = config.on_reject ?? "abort";
    if (!["abort", "skip", "retry"].includes(onReject)) {
      errors.push(`Gate step ${rid(config)}: 'on_reject' must be 'abort', 'skip', or 'retry'.`);
    }
    if ("verdict_input" in config && (typeof config.verdict_input !== "string" || config.verdict_input === "")) {
      errors.push(`Gate step ${rid(config)}: 'verdict_input' must be a non-empty string.`);
    }
    if (
      (onReject === "abort" || onReject === "retry") &&
      Array.isArray(options) &&
      options.every((o) => typeof o === "string")
    ) {
      const rejectChoices = ["reject", "abort"];
      if (!options.some((o) => rejectChoices.includes(o.toLowerCase()))) {
        errors.push(`Gate step ${rid(config)}: on_reject=${JSON.stringify(onReject)} but options has no 'reject' or 'abort' choice.`);
      }
    }
    if ("payload" in config && typeof config.payload !== "boolean") {
      errors.push(`Gate step ${rid(config)}: 'payload' must be true or false.`);
    }
    errors.push(...validateGateContext(config, rid(config)));
    return errors;
  }
}

function isRejection(choice) {
  const c = String(choice).toLowerCase();
  return c === "reject" || c === "abort";
}

// The manifest a context gate paused with (its step result is still PAUSED
// and carries a non-empty head_sha), or null — a "Decision list unavailable"
// pause showed no list, so it counts as nothing shown.
function pausedManifest(previous) {
  const out = previous?.output;
  if (
    previous?.status !== StepStatus.PAUSED ||
    typeof out?.head_sha !== "string" ||
    out.head_sha === "" ||
    !Array.isArray(out.decisions)
  ) {
    return null;
  }
  return {
    message: out.message,
    decisions: out.decisions,
    since_sha: out.since_sha,
    no_changes: out.no_changes,
    truncated_count: out.truncated_count,
    head_sha: out.head_sha,
    ...(typeof out.mr_link === "string" && safeMrLink(out.mr_link) ? { mr_link: out.mr_link } : {}),
  };
}

// The unavailable_kind a context gate paused with when it showed "Decision
// list unavailable" (its paused output carries a manifest whose head_sha is
// null/empty), else null — the approver was shown that no list could be
// built, and why (S1, T2). A pause without a recorded kind counts as none.
function pausedUnavailableKind(previous) {
  const out = previous?.output;
  if (
    previous?.status !== StepStatus.PAUSED ||
    !Array.isArray(out?.decisions) ||
    !(out.head_sha === null || out.head_sha === undefined || out.head_sha === "")
  ) {
    return null;
  }
  return typeof out.unavailable_kind === "string" ? out.unavailable_kind : null;
}

// The gate's evaluated `context.link` when it is a safe http(s) URL, else
// null. Templated like `message`; never throws (S5).
function gateMrLink(ctx, context) {
  if (typeof ctx?.link !== "string") return null;
  try {
    const value = ctx.link.includes("{{") ? evaluateExpression(ctx.link, context) : ctx.link;
    return safeMrLink(value);
  } catch {
    return null;
  }
}

function shortSha(sha) {
  return typeof sha === "string" && sha !== "" ? sha.slice(0, 7) : "none";
}

function rid(config) {
  return `'${config.id ?? "?"}'`;
}

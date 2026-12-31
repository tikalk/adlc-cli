# Graph Report - adlc-cli  (2026-12-30)

## Corpus Check
- cluster-only mode — file stats not available

## Summary
- 1812 nodes · 5321 edges · 75 communities (70 shown, 5 thin omitted)
- Extraction: 100% EXTRACTED · 0% INFERRED · 0% AMBIGUOUS · INFERRED: 17 edges (avg confidence: 0.83)
- Token cost: 0 input · 0 output

## Community Hubs (Navigation)
- Community 0
- Community 1
- Community 2
- Community 3
- Community 4
- Community 5
- Community 6
- Community 7
- Community 8
- Community 9
- Community 10
- Community 11
- Community 12
- Community 13
- Community 14
- Community 15
- Community 16
- Community 17
- Community 18
- Community 19
- Community 20
- Community 21
- Community 22
- Community 23
- Community 24
- Community 25
- Community 26
- Community 27
- Community 28
- Community 29
- Community 30
- Community 31
- Community 32
- Community 33
- Community 34
- Community 35
- Community 36
- Community 37
- Community 38
- Community 39
- Community 40
- Community 41
- Community 42
- Community 43
- Community 44
- Community 45
- Community 46
- Community 47
- Community 48
- Community 49
- Community 50
- Community 51
- Community 52
- Community 53
- Community 54
- Community 55
- Community 56
- Community 57
- Community 58
- Community 59
- Community 60
- Community 61
- Community 62
- Community 63
- Community 64
- Community 65
- Community 66
- Community 67
- Community 68
- Community 69
- Community 70
- Community 71
- Community 72

## God Nodes (most connected - your core abstractions)
1. `WorkflowEngine` - 76 edges
2. `out()` - 65 edges
3. `tint()` - 47 edges
4. `style()` - 46 edges
5. `err()` - 44 edges
6. `combine()` - 43 edges
7. `error()` - 42 edges
8. `cmdAdd()` - 36 edges
9. `runNewTree()` - 36 edges
10. `cmdUpdate()` - 35 edges

## Surprising Connections (you probably didn't know these)
- `buildPlugin()` --calls--> `installHooks()`  [EXTRACTED]
  evals/opencode-session-end/tests/test_check_session_end.mjs → src/hooks.mjs
- `buildPlugin()` --calls--> `resolveHooks()`  [EXTRACTED]
  evals/opencode-session-end/tests/test_check_session_end.mjs → src/hooks.mjs
- `buildPlugin()` --calls--> `getHookAgentConfig()`  [EXTRACTED]
  evals/opencode-session-end/tests/test_check_session_end.mjs → src/registry.mjs
- `ctx()` --calls--> `StepContext`  [EXTRACTED]
  tests/workflow-parity.test.mjs → src/workflow/base.mjs
- `contextFor()` --calls--> `StepContext`  [EXTRACTED]
  tests/workflow-shell-env.test.mjs → src/workflow/base.mjs

## Import Cycles
- None detected.

## Communities (75 total, 5 thin omitted)

### Community 0 - "Community 0"
Cohesion: 0.03
Nodes (73): ref_node_assert, ref_node_child_process, ref_node_fs, ref_node_http, ref_node_os, ref_node_path, ref_node_test, ref_node_url (+65 more)

### Community 1 - "Community 1"
Cohesion: 0.06
Nodes (74): ref_node_crypto, createCoderProvider(), hasHandle(), provision(), runStream(), handleFilePath(), readHandleFile(), resume (+66 more)

### Community 2 - "Community 2"
Cohesion: 0.06
Nodes (72): appendDroppedDefaults(), cmdMcpInstall(), isPlainObject(), printGapReport(), printReport(), reportByHand(), reportNoAdapter(), SUPPORTED (+64 more)

### Community 3 - "Community 3"
Cohesion: 0.05
Nodes (70): ADR-0414, ref_node_readline, autoPassChoice(), buildGateManifest(), clean(), commonDir(), compareUrl(), CONTEXT_KEYS (+62 more)

### Community 4 - "Community 4"
Cohesion: 0.06
Nodes (36): ADR-0515, repr(), RunStatus, StepStatus, dispatchDefaultErrors(), getValidStepTypes(), ADR-0362, ADR-0390 (+28 more)

### Community 5 - "Community 5"
Cohesion: 0.11
Nodes (46): buildCopilotHooks(), buildDispatcherCommand(), buildJsonNestedHooks(), buildOpenCodeHooks(), buildOpenCodeV2Setup(), buildTomlFragment(), fetchEventsManifest(), fetchGitHubRaw() (+38 more)

### Community 6 - "Community 6"
Cohesion: 0.10
Nodes (34): checkOne(), cmdAudit(), cmdFormat(), collectFiles(), detectOptions(), parseSinceMs(), readInput(), walkMarkdown() (+26 more)

### Community 7 - "Community 7"
Cohesion: 0.16
Nodes (35): applyStyle(), asText(), cellWidth(), colorEnabled(), detectColorSupport(), ADR-0409, padEnd(), padStart() (+27 more)

### Community 8 - "Community 8"
Cohesion: 0.09
Nodes (42): ADR-0488, currentHeadSha(), ARTIFACT_FIELDS, CANONICAL_EVENT_TYPES, captureStepLog(), defaultMemRead(), defaultSessionQuery(), dumpAgentSession() (+34 more)

### Community 9 - "Community 9"
Cohesion: 0.12
Nodes (42): cmdWorkflow(), cmdWorkflowAdd(), cmdWorkflowBoard(), cmdWorkflowPark(), cmdWorkflowRef(), cmdWorkflowRestore(), cmdWorkflowResume(), cmdWorkflowRun() (+34 more)

### Community 10 - "Community 10"
Cohesion: 0.17
Nodes (31): agentHeader(), ALL_AGENTS(), cmdAdd(), cmdRemove(), cmdStatus(), cmdUpdate(), isReferenceOnly(), ADR-0507 (+23 more)

### Community 11 - "Community 11"
Cohesion: 0.19
Nodes (31): ADR-0368, cmdAgentList(), applyColorMode(), dispatch(), ADR-0406, parseArgs(), requestsJsonFormat(), runNewTree() (+23 more)

### Community 12 - "Community 12"
Cohesion: 0.08
Nodes (22): ADR-0522, WorkflowEngine, EXISTING_COMMANDS, ADR-0444, STEP_IDS, stubbedWorkflow(), installFakeAgent(), ADR-0542 (+14 more)

### Community 13 - "Community 13"
Cohesion: 0.12
Nodes (27): checkoutOwnMr(), excludeLocally(), git(), isSubmodulePath(), listCodeRepos(), projectPathOfUrl(), resolveSubmoduleUrl(), syncMr() (+19 more)

### Community 14 - "Community 14"
Cohesion: 0.13
Nodes (29): appendGitignoreRules(), cmdWorkspaceSetup(), isEmptyDir(), isHttpUrl(), isPathWithinRoot(), isRegisteredSubmodule(), isSafeGitRef(), isSafeGitRemote() (+21 more)

### Community 15 - "Community 15"
Cohesion: 0.11
Nodes (12): StepContext, atomicWriteJson(), markRunFailed(), questionMessage(), RunState, gateStepIds(), syncRunRef(), stateFail() (+4 more)

### Community 16 - "Community 16"
Cohesion: 0.14
Nodes (29): applyFilter(), buildNamespace(), coerceNumber(), COMPARISON_OPERATORS, conditionHasMalformedExpressionBlock(), conditionIsInterpolatedToText(), conditionIsNeverEvaluated(), evaluateCondition() (+21 more)

### Community 17 - "Community 17"
Cohesion: 0.09
Nodes (26): src_events_fetcheventsmanifest, src_events_installevents, src_events_readlocaleventsmanifest, src_events_removeevents, src_events_resolveevents, AGENTS, BODY_INJECTION_EVENTS, BODY_INJECTION_HOOKS (+18 more)

### Community 18 - "Community 18"
Cohesion: 0.11
Nodes (25): ADR-0497, checkRemote(), EXCLUDED_RUN_FILES, gitOrThrow(), MIDRUN_EXCLUDED_FILES, ADR-0391, ADR-0393, ADR-0475 (+17 more)

### Community 19 - "Community 19"
Cohesion: 0.12
Nodes (24): ADR-0531, RFC-3986, captureStepTranscript(), decodeJsonStringBody(), emitStepTranscript(), fastFailureThresholdSeconds(), MAX_QUESTION_PAUSES, MAX_QUESTIONS_PER_PAYLOAD (+16 more)

### Community 20 - "Community 20"
Cohesion: 0.14
Nodes (16): ADLC_CLI_ROOT, assertSafeId(), assertSafeWorkflowUrl(), __dirname, fetchWorkflowFromUrl(), __filename, getBundledCatalogPath(), getBundledWorkflowsDir() (+8 more)

### Community 21 - "Community 21"
Cohesion: 0.16
Nodes (18): StepBase, BUILTIN_STEP_TYPES, getStepType(), ADR-0390, registerBuiltinSteps(), registerStep(), CommandStep, PromptStep (+10 more)

### Community 22 - "Community 22"
Cohesion: 0.14
Nodes (25): buildArgsLine(), buildBody(), buildExecutionBody(), buildInlineBody(), buildTomlHeader(), buildUserInputBlock(), buildWrapperBody(), buildYamlHeader() (+17 more)

### Community 23 - "Community 23"
Cohesion: 0.08
Nodes (25): bin, adlc-cli, adlc-skills-cli, description, engines, node, files, homepage (+17 more)

### Community 24 - "Community 24"
Cohesion: 0.17
Nodes (23): assertUnavailableApproveCompletes(), commitAll(), developRepo(), FACTORY_V1, featureRepo(), gateYaml(), git(), initRepo() (+15 more)

### Community 25 - "Community 25"
Cohesion: 0.12
Nodes (18): commitAll(), git(), initRepo(), logEntries(), MANIFEST_KEYS, ADR-0391, persistedState(), record() (+10 more)

### Community 26 - "Community 26"
Cohesion: 0.19
Nodes (14): WorkflowDefinition, findCommentIndex(), FlowParser, isFullyQuoted(), parseFlow(), parseScalarToken(), parseYaml(), parseBlock() (+6 more)

### Community 27 - "Community 27"
Cohesion: 0.17
Nodes (22): ref_node_tty, BODY_INJECTION_EVENTS, confineScriptPath(), detectScriptVariant(), ensurePs1Bom(), findLauncher(), findProjectRoot(), findSkill() (+14 more)

### Community 28 - "Community 28"
Cohesion: 0.23
Nodes (16): cmdAgentRun(), parseRunArgs(), runAgentInteractive(), classifyAgentExit(), getRunProfile(), RUN_PROFILES, runAgentKey(), handleInlineHitl() (+8 more)

### Community 29 - "Community 29"
Cohesion: 0.19
Nodes (5): StepResult, typeName(), looseEqForInput(), rid(), validateCondition()

### Community 30 - "Community 30"
Cohesion: 0.16
Nodes (17): CLI, commitAll(), engineFor(), FACTORY_GATE_RECORDS, FACTORY_V1, git(), initRepo(), INVALID_CONTEXTS (+9 more)

### Community 31 - "Community 31"
Cohesion: 0.14
Nodes (15): ADR-0542, TRANSIENT_SYSTEM_ERRORS, exec, loadExitCodes(), ADR-0542, run(), WORKTREE, BIN (+7 more)

### Community 32 - "Community 32"
Cohesion: 0.14
Nodes (20): child_head_sha(), count_unpushed(), discover_child_repos(), DISPLAY_BRANCH, DISPLAY_DIRTY, DISPLAY_DRIFT, DISPLAY_NAME, DISPLAY_SUBMOD (+12 more)

### Community 33 - "Community 33"
Cohesion: 0.17
Nodes (17): bumpYaml(), commitAll(), featureRepo(), fileStepCmd(), git(), initRepo(), logEntries(), ADR-0391 (+9 more)

### Community 34 - "Community 34"
Cohesion: 0.18
Nodes (17): commitAll(), FACTORY_YAML, featureRepo(), fileStepCmd(), git(), initRepo(), logEntries(), persistedState() (+9 more)

### Community 35 - "Community 35"
Cohesion: 0.17
Nodes (19): CLI, cloneSetup(), commitAll(), configure(), findBackslashName(), findFileRecursive(), git(), HANDLE (+11 more)

### Community 36 - "Community 36"
Cohesion: 0.10
Nodes (19): adlc-cli, author, bin, adlc-skills-cli, dependencies, adlc-cli, deprecated, description (+11 more)

### Community 37 - "Community 37"
Cohesion: 0.18
Nodes (13): SLACK_ENV_VARS, stripSlackEnv(), prepareStepOutput(), readStepOutput(), runContextEnv(), emitStepTranscript(), envText(), execAsync() (+5 more)

### Community 38 - "Community 38"
Cohesion: 0.18
Nodes (19): assertPermanentKindApproveCompletes(), assertRePausedNothingApproved(), commitAll(), developRepo(), diffFailingGitDir(), featureRepo(), gateYaml(), git() (+11 more)

### Community 39 - "Community 39"
Cohesion: 0.20
Nodes (8): Lease, loadForHelper(), ADR-0395, ADR-0475, ADR-0490, stateAdvance(), statePause(), stepIndex()

### Community 40 - "Community 40"
Cohesion: 0.18
Nodes (14): TRACE_SCHEMA_VERSION, cloneOf(), commitAll(), configure(), git(), ADR-0362, ADR-0364, ADR-0478 (+6 more)

### Community 41 - "Community 41"
Cohesion: 0.20
Nodes (15): CLI_ROOT, cloneOf(), commitAll(), configure(), git(), ADR-0475, ADR-0477, remoteRefSha() (+7 more)

### Community 42 - "Community 42"
Cohesion: 0.21
Nodes (15): ADR-0511, cmdFactorySetup(), PROVIDERS, cmdTeamRepair(), cmdTrigger(), cmdTriggerRender(), isPositiveInt(), RATE_UNITS (+7 more)

### Community 43 - "Community 43"
Cohesion: 0.31
Nodes (13): chainMcpInstall(), cmdTeamSetup(), cmdTeamUpdate(), interimValidateDirectives(), ADR-0386, resolveTeamSetupScript(), scriptSupportsWire(), readInitOptions() (+5 more)

### Community 44 - "Community 44"
Cohesion: 0.28
Nodes (14): AUTH_HEADER, backslashesBefore(), distinctKey(), redactDocument(), redactHeaders(), redactJson(), redactJsonl(), redactString() (+6 more)

### Community 45 - "Community 45"
Cohesion: 0.27
Nodes (14): FACTORY_YAML, installExecuteFake(), installFakeAgent(), ADR-0431, ADR-0444, ADR-0515, project(), runFactory() (+6 more)

### Community 46 - "Community 46"
Cohesion: 0.19
Nodes (11): parseFrontmatter(), parseSimpleYaml(), loadSkill(), resolveInvocation(), scanSkillsDir(), BIN, exec, ADR-0507 (+3 more)

### Community 47 - "Community 47"
Cohesion: 0.13
Nodes (11): bare, base, CLI, HERE, ADR-0362, ADR-0364, ADR-0477, ADR-0478 (+3 more)

### Community 48 - "Community 48"
Cohesion: 0.14
Nodes (9): BIN, CODEX_OK, CONTEXT7, exec, GIT_BASH_DIR, REPO_ROOT, run(), TENANT_URL (+1 more)

### Community 49 - "Community 49"
Cohesion: 0.20
Nodes (10): CLI, installFakeAgent(), ADR-0542, project(), ROOT, run(), tempDir(), temps (+2 more)

### Community 50 - "Community 50"
Cohesion: 0.25
Nodes (13): buildBoardIndex(), fetchRemoteRefs(), git(), gitText(), localRuns(), ADR-0325, ADR-0475, ADR-0476 (+5 more)

### Community 51 - "Community 51"
Cohesion: 0.21
Nodes (12): buildRunSummary(), cleanField(), formatDuration(), MARK, ADR-0416, readJson(), readLines(), renderSummaryText() (+4 more)

### Community 52 - "Community 52"
Cohesion: 0.21
Nodes (11): CLI, configure(), git(), HERE, ADR-0476, ADR-0490, repo(), tempDir() (+3 more)

### Community 53 - "Community 53"
Cohesion: 0.24
Nodes (10): CLI, configure(), git(), remoteState(), repo(), runAndWatchRemote(), tempDir(), temps (+2 more)

### Community 54 - "Community 54"
Cohesion: 0.21
Nodes (12): abortedRun(), BIN, completedRun(), failedRun(), gateProject(), INPUTS, LANE_STEPS, runGate() (+4 more)

### Community 55 - "Community 55"
Cohesion: 0.27
Nodes (11): paths.sh script, check_gitignore_rules(), create_adlc_structure(), discover_child_repos(), get_remote_url(), is_excluded(), is_submodule(), is_tracked_in_parent() (+3 more)

### Community 56 - "Community 56"
Cohesion: 0.24
Nodes (9): commitAll(), git(), repo(), resume(), run(), tempDir(), temps, workflow() (+1 more)

### Community 57 - "Community 57"
Cohesion: 0.19
Nodes (8): BIN, exec, git(), GIT_ENV, GIT_ONLY_YML(), makeSuperprojectClone(), POSIX_ONLY, run()

### Community 58 - "Community 58"
Cohesion: 0.30
Nodes (11): cmdWorkflowList(), cmdWorkspaceSyncMr(), blank(), detail(), heading(), ADR-0444, out(), section() (+3 more)

### Community 59 - "Community 59"
Cohesion: 0.22
Nodes (9): ADR-0001, ADR-0521, installFakeAgent(), ADR-0431, project(), ROOT, SUPERVISED_YAML, tempDir() (+1 more)

### Community 60 - "Community 60"
Cohesion: 0.20
Nodes (7): BASH, extractBlock(), HERE, runSnippet(), SCRIPT, SCRIPT_PATH, SKIP_FAKED

### Community 62 - "Community 62"
Cohesion: 0.27
Nodes (7): behaviourDir(), loadSettleRun(), ROOT, runSettle(), tempDir(), temps, WORKFLOWS

### Community 63 - "Community 63"
Cohesion: 0.36
Nodes (5): errorText(), mapOpenCode(), mapStreamJson(), normalizeLine(), expected

### Community 64 - "Community 64"
Cohesion: 0.33
Nodes (5): ADR-0479, gradeSessionEnd(), buildPlugin(), COMBINED_MANIFEST, MANIFEST

### Community 65 - "Community 65"
Cohesion: 0.33
Nodes (4): CLI, project(), tempDir(), temps

### Community 66 - "Community 66"
Cohesion: 0.67
Nodes (3): flushStdio(), flushStream(), main()

### Community 67 - "Community 67"
Cohesion: 0.53
Nodes (3): ensureUtf8Bom(), normalizePs1Scripts(), UTF8_BOM

### Community 68 - "Community 68"
Cohesion: 0.90
Nodes (4): assert_exists(), fail(), pass(), e2e-profiles.sh script

### Community 69 - "Community 69"
Cohesion: 0.90
Nodes (4): assert_exists(), fail(), pass(), e2e-workspace.sh script

### Community 70 - "Community 70"
Cohesion: 0.50
Nodes (3): ref_node_module, require, result

## Knowledge Gaps
- **366 isolated node(s):** `evalConfig`, `ADR-0479`, `MANIFEST`, `COMBINED_MANIFEST`, `name` (+361 more)
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 540 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **5 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `WorkflowEngine` connect `Community 12` to `Community 0`, `Community 3`, `Community 4`, `Community 9`, `Community 15`, `Community 20`, `Community 21`, `Community 24`, `Community 25`, `Community 29`, `Community 30`, `Community 31`, `Community 33`, `Community 34`, `Community 35`, `Community 38`, `Community 39`, `Community 40`, `Community 41`, `Community 45`, `Community 49`, `Community 53`, `Community 54`, `Community 56`, `Community 59`, `Community 62`, `Community 65`?**
  _High betweenness centrality (0.031) - this node is a cross-community bridge._
- **Why does `createCoderSshTransport()` connect `Community 1` to `Community 0`?**
  _High betweenness centrality (0.011) - this node is a cross-community bridge._
- **What connects `evalConfig`, `ADR-0479`, `MANIFEST` to the rest of the system?**
  _366 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `Community 0` be split into smaller, more focused modules?**
  _Cohesion score 0.034451612903225806 - nodes in this community are weakly interconnected._
- **Should `Community 1` be split into smaller, more focused modules?**
  _Cohesion score 0.06052093973442288 - nodes in this community are weakly interconnected._
- **Should `Community 2` be split into smaller, more focused modules?**
  _Cohesion score 0.05727848101265823 - nodes in this community are weakly interconnected._
- **Should `Community 3` be split into smaller, more focused modules?**
  _Cohesion score 0.05094905094905095 - nodes in this community are weakly interconnected._

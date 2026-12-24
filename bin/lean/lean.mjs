// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Core work-on: ONE plain builder session does the work, ONE read-only reviewer answers two questions, and
 * ForgeDock registers everything on GitHub (labels, one register comment, PR, merge). No investigation, synthesis,
 * severity taxonomy, risk tiers or local CI gates. All effects are injected through `io` so it is unit-testable.
 */
import { isClassSync } from "./merged-park.mjs";
import { routeEscalation, labelEditArgs, ROUTES } from "./escalation-route.mjs";
import { releaseMergeHold, ledgerIoFromGh } from "./release-merge-hold.mjs";
import { parkedOf, parkedText } from "./parked.mjs";
import { stagingRedHold } from "./staging-red-hold.mjs";
import { issuePrMarker, supersedeOlderPrs, openPrBlockingClose } from "./orphan-pr.mjs";
import { siblingDedupeMode, siblingDuplicates, mergedDuplicate, supersededComment } from "./sibling-dup.mjs"; // #6337
import { resolveFindingLabel } from "./findinglabel.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, mkdirSync, rmSync } from "node:fs";
import { evaluateTestPolicy, failsOnBase, issueNamedTests } from "./testpolicy.mjs"; // #6715
import { runProbes, parseProbesMode, probesBuildBlock, probesEdited, PROBES_FILE } from "./probes.mjs"; // #6713
import { prepareEnv, verifyStage, parseBudget, TESTER_RUN_SYSTEM } from "./verify-runner.mjs"; // #6714
import { join, dirname, basename, delimiter } from "node:path";
import { isAbsPath } from "./winspawn.mjs";
import { hostname as osHostname, tmpdir as osTmpdir } from "node:os";
import { appendEvent } from "../engine/runlog.mjs";
import { testAdequacyRows, testAdequacyFailures, testAdequacyTelemetry, adequacyCounts, regressionRan } from "./testadequacy.mjs";
import { preflightFindings, evidenceFiles } from "./conformance-preflight.mjs";
import { prefillMatrix } from "./matrix-prefill.mjs";
import { readSelfReview, compareSelfReview, firstReviewRecord, selfCheckFailures, CONFORMANCE_MATRIX_EMPTY } from "./selfreview.mjs";
import { codeForTerminalReason, parkedLabel, OUTCOME_CODES, ENV_VALIDATE_TIMEOUT, ENV_VALIDATE_PLACEMENT, ENV_ENGINE_OWNED_CODES } from "../engine/outcome-codes.mjs";
import { ciPollDelayMs, ENGINE_VERSION, DEFAULT_MAX_SESSION_LIMIT_PAUSES, DEFAULT_SESSION_LIMIT_WAIT_MS, parseLeaseHolder, sanitizeLeaseHost } from "../engine.mjs";
import { isTrustedActor, openDependency, laneMergedPrs, dependencyOnLane, isTrustedComment, decomposedSubissues, isDecomposedRecord, reopenRevokedDecomposition } from "../engine/phases.mjs";
import { createHash, randomBytes } from "node:crypto";
import { buildInputSnapshot } from "./input-snapshot.mjs"; // #6420
import { otherLaneOwner } from "./lanelock.mjs";
import { openClaimingPr, overridden, CLAIM_CODE } from "./claimed.mjs"; // #6742
import { stampText, checkStamp } from "./stagestamp.mjs";
import { acquireBranchLock, waitPidsExit } from "./branchlock.mjs";
import { parseRecurrenceConfig } from "./recurrence.mjs"; // #5751: hot-area locks only; recurrence design routing was cut (#6083)
import { areaOf, acquireHotArea } from "./hotarea.mjs"; // #5751
import { isEnvValidateFailure, outputTail, contractRuleCounts, onlyTestPlanProblems, isTestPath, applyValidateRecipes, rewriteProjectDirCommand, deferChecklessPostDeploy, autoPostDeployE2e, applyRequirementDecisions, dedupeAddRequirements, loneE2eRows, reproEnvMiss, resolveForgedockPaths, resolvingIo, portableForgedockPaths, FORGEDOCK_CHECKS_VAR, FORGEDOCK_ENTRY_VAR, describesUnrunnableCommand, removedPathsOf, TRACKED, normalizeKindModes, blockingFailures, splitAdvisory, unverifiedRequirements, mutationTargets, mutationFailures, runMutationCheck, MUTATION_SURVIVED, isBugIssue, scopeText, explainFailures, inIssue, validateContract, snapQuotes, cliUsageError, normalizeRunnerCommand, applyAmendments, baseFailingIds, precheck, alreadyFixedOnBase, READONLY_PROD_RE, EXTERNAL_NEED_RE, intakeHostWork, repoTracks, dropScopeValidates, tagOutOfBand, parseReview, decide, mergeReviewRows, reviewCoverage, reaskable, criterionLines, closePlan, followupItems, renderPendingFollowups, bucketTally, pendingTracking, unnamedEdges, structureNote, convertDelivered } from "./conformance.mjs";
import { checkAdmission, hostParallelism, quotaCores, ADMISSION_RETRY_SECONDS } from "./admission.mjs";
import { namedPaths, isTrustedIssueComment, prodFailureSignal, sandboxVerdict } from "./prefilter.mjs";
import { createStageReporter, fixReason } from "./stage.mjs";
import { writeStatus, postUpsert, postKeyed, isKeyedPost, isStatusPost, isUpsertPost, hasSection, clearPipelineLabels, IN_PLACE_MARKERS, commentId, contractKey } from "./statuscomment.mjs";
import { decidePost } from "./commentstate.mjs"; // #5979
import { repeatSignature, countIdentical, shouldPark, summaryComment } from "./failure-stop.mjs"; // #5979
import { baseHealth, fetchBaseChecks, fetchRecentPrChecks, baseRedComment, hasAdmitComment, classifyDryRun, renderStamp, stampable, repeatCounted, inputOf, fingerprintStop, stopReason, admitEvent } from "./admit.mjs"; // #6206
import { checksAt, mergeCheckEntries, CHECKS_FILE } from "./postdeploy-check.mjs";
import { matchBaselines, baselineFailures, foldRegression, classifyFailingRuns, baselineEnvFailures } from "./baselines.mjs";
import { readRollouts, detectNewOffKeys, rolloutModes, liveDeferralBlocks } from "./activation.mjs";
import { scanProdDisabled, disabledDepReqs } from "./proddefault.mjs"; // #6497
import { toolMisses } from "./toolplace.mjs";
import { loadImageManifest, manifestProvides } from "../pool/image-manifest.mjs";
import { hasRecipe, installLaneTools, genericInstallCommands, missingPythonModules, RECIPES } from "../pool/lane-tools.mjs";
import { probeValidateTools, toolProbeEvent } from "./toolprobe.mjs"; // #6269
import { testRunnerProblems, hostOnlyProblems, preflightProbes, preflightProblems, hostEnvDefects, unsetEnvVars, runPreflight, knownToContract, declaredEnv, resolvesInRepo, envProbeCommand, depInstallFailures, toolMissingInstalls, testRunSummary, projectBinDirs, withLocalBins, manifestDepOwner, collectOnlyCommand, collectImportMiss, contractCommands } from "./preflight.mjs";
import { resolveLane, isDefaultLane, isShippedLane, DEFAULT_STAGING_BRANCH } from "./lane.mjs";
import { splitGate, rationaleLine, decomposeDecision, DEFAULT_MAX_REQUIREMENTS } from "./decompose.mjs";
import { ceilingFor, ceilingInfo, modelInfo, restartDecision, DEFAULT_CEILING, WINDOW_SHARE, RESTART_COST_USD, CACHE_READ_USD, REAL_LIMIT_SHARE, predictRestart, handoffFacts, routeHandoff, buildReadsOf, NARROW_NOTE } from "./ceiling.mjs";
import { dockerLabels, LEDGER_TTL_MS } from "./ledger.mjs";
import { batchImageCache, envNamesOf, provisionSandboxes } from "./testsandbox.mjs";
import { repoKey, estimateCostUsd } from "../runner.mjs";
import { depcacheNamespace } from "./depcache.mjs";
import { laneConfigEnv } from "./hostconfig.mjs"; // #5917
import { prepareToolchain } from "./toolchain.mjs";
import { toolStats } from "./toolstats.mjs";
import { readTestMap, readTestMapAtRef, selectCommands, mergeChecks, factsPath, TEST_MAP_FILE } from "./testmap.mjs";
import { affectedCommands, collectProbe } from "./affected-tests.mjs";
import { deriveCiPrecheck, ciPrecheckOutcome, parseCiPrecheckConfig } from "./ci-precheck.mjs";
import { attestConfigSync, attestationDecision, attestStale, postAttestations } from "./ci-budget.mjs";
import { runChecks, runWithTimeoutRetry, splitPrecheckResults, isUnrunnableCheck, checkFailureSignature, ENV_UNRUNNABLE, timedOutDetail, planPrecheck, worktreeFingerprint, selfCheckState, quietFailure, checkFailureTail, CHECK_PLAN_FILE, SELF_CHECK_FILE, CHECK_LOG_DIR } from "./precheck.mjs";
import { makeGhMeter, ghCallsEvent } from "./gh-budget.mjs";
import { retrying, ghCacheRetry, refreshAuthOnce, runRefreshScript, GH_AUTH_RE, GH_AUTH_RETRY_SECONDS, PUSH_TRANSIENT_RE, PUSH_PERMANENT_RE, GH001_RE, GH_TRANSIENT_RE, MERGE_TRANSIENT_RE, MERGE_CONFLICT_RE } from "./retry.mjs";
import { renderInvestigation, renderImplementation, renderReview, renderPrBody, renderTrajectory, renderContract, renderAmendments, renderShadowReview, parseContractComment, parseAmendmentsComment, contractJson, capComment, sanitizeMd, MAX_COMMENT_CHARS, recoveryEvidence } from "./render.mjs";
import { parseVerifierConfig, pickVerifierModel, changedSymbols, callersOf, verifierBudget, verifierPrompt, parseVerifierFindings, findingsToFailures, renderVerifierNote, VERIFIER_SYSTEM } from "./verifier.mjs";
import { computeTrigger, riskPathHits, TRIGGER_MODES, pathDomains, parseEnforceDomains } from "./review-trigger.mjs";
import { areasOf, areaPropsBlock } from "./areaprops.mjs";
import { hostCapabilityBlock, contractHostNeeds } from "./execution.mjs";
import { baseMergeOnlyBlock, envGapBlockCode, isTestPolicyConflict, toolGapFailures, packageDirsMissingDeps, failureOutsideDiff } from "./envgap.mjs"; // #6106

const MISSING_TOOL_RE = /command not found|not found in PATH|no such file or directory.*\b(?:docker|promtool)\b|\b(?:docker|promtool)\b[^\n]{0,80}(?:not (?:installed|found|available)|no such file|cannot connect|daemon)|cannot connect to the docker daemon|no docker daemon|image[^\n]{0,30}present locally|unable to find image|valid docker environment|no module named|ModuleNotFoundError|\bENOENT\b[^\n]{0,60}spawn/i;
/** #4685: true when a builder's block summary names a missing tool or module (environment), not a credential. */
/** #5623: a contract problem the builder can fix in its own session (shape, typed fields, test-plan rules, check ids), as
 * opposed to one that needs the issue changed (quote not verbatim) or a person. */
export function contractSelfCorrectable(problems) {
  const list = Array.isArray(problems) ? problems : [];
  return list.length > 0 && !list.every((x) => /: quote is not verbatim/.test(String(x)));
}

export function missingToolBlock(summary) { return MISSING_TOOL_RE.test(String(summary ?? "")); }
import { reserveForBuild, revalidate } from "./seqreserve.mjs";
import { patchEcho, mutationsOf, runReproMutations, classifyRepro } from "./reproquality.mjs";
import { writeDigest } from "./lane-digest.mjs";
import { enumLiteralFindings, describeViolation } from "./enumconstraints.mjs";
import { CHECKS_CLI, FORGEDOCK_CLI, REVIEWER_SYSTEM, LEAN_DIR, RESULT_FILE, INVESTIGATION_FILE, IMPLEMENTATION_FILE, CONTRACT_FILE, builderPlanPrompt, builderImplementPrompt, contractCorrectionPrompt, contractCorrectionApiPrompt, CONTRACT_CORRECTION_SYSTEM, apiEditPrompt, API_EDIT_SYSTEM, conformanceResumePrompt, reviewerPrompt, investigationVerdict, decisionNote, reviewerRepairPrompt, reviewShards, reviewShardPrompt, REVIEW_DIFF_MAX_BYTES, blockCorrectionPrompt, HUMAN_BLOCK_REASONS, structurePrompt, hotspotPlanNote, hotspotBuildRule, reproPlanNote, unrunnableValidateNote, pagePlanNote, contextPackNote, buildOpeningNote, sequenceBuildRule, ciFailurePrompt, ciUnavailablePrompt, precheckFailurePrompt, contextRestartPrompt, routeDigestPrompt, turnBudgetWrapupPrompt, syncChecks, GROUPING_SYSTEM, enumeratingPlanNote, enumeratingBuildRule, invariantsPlanNote, invariantsBuildRule, missingEntriesPrompt, sequencePrompt, sequenceSyncNote, sequenceSyncPrompt, fixSessionPrompt, postMergeFailurePrompt, duplicateExportsPrompt, execBitsPrompt, migrationGeneratorPrompt, i18nCopiesPrompt, enumLiteralsPrompt, narrowFixPrompt } from "./prompts.mjs";
import { autoRepairContract } from "./contract-repair.mjs";
import { segmentSpans, spanPromptBlock } from "./skeleton.mjs"; // #6562
import { postMergeCommands } from "./postmerge.mjs";
import { makeIssueCap, isCapCode, renderCapStop } from "./attempts.mjs"; // #7033
import { reportParityGaps, splitParityGaps, classifyBaseRed, diffTouchesGuard, attribute as attributeBaseRed, runOnBase, reportBaseRed, recordBaseVerdict, bypassesGuard, missingTrackedFile } from "./basered.mjs"; // #5239
import { guardAfterMerge, withHistoryRows } from "./guards.mjs";
import { launchSurfaceNotes } from "./launchsurfaces.mjs";
import { parseProdParity, prodParityFailures as prodParityOf } from "./prodparity.mjs";
import { routePathsFromFiles, routeReachabilityFailures } from "./routecheck.mjs";
import { outcomeEvidenceFailures, rawChecksAt } from "./outcomeevidence.mjs";
import { recordGateVerdict } from "./gate-stats.mjs"; // #6208
import { pageFailures, designSpecApproved, designLabelApproved, pageFiles, designOnlyFiles } from "./pagegate.mjs"; // #5428
import { captureVisualCheck, publishToRef, visualMarkdown } from "./page-capture.mjs"; // #5770
import { captureRoutes, captureRoutesNote } from "./capture-routes.mjs"; // #7055
import { uiBuildRule, uiIssue, uiChanged } from "./ui-quality.mjs"; // #5330
import { designGate, designGateNote, designFailures, visualParkNote, specRouteRows, bindingNote, specApproved as designSpecOk, inheritedApproval, designFiles } from "./design-gate.mjs"; // #5330
import { parseCoupled, coupledFailures } from "./coupled.mjs";
import { analyzeRelaxations, relaxationFailures } from "./relaxation.mjs";
import { startSpeculative } from "./overlap.mjs";
import { commandFor, loadGuards, selectGuards, runGuards, supersededIds, supersessionComment, weakGuardNotes } from "./guardgate.mjs";
import { buildMergeLedger } from "../stats/quality-ledger.mjs";
import { PREFLIGHT_LOG_FILE, PRECHECK_SELFCHECK_EVENT, parsePreflightEvents, preflightSummary, precheckSummary, precheckCleanOnTree, failureIds } from "./preflight-log.mjs";
import { roundSignature, futileRound } from "./futile-round.mjs";
import { freshFix, locatedFindings, decisionFinding, issueSummary, firstPassOf, zeroReworkOf, sessionCostDelta, mergeNarrowTasks, capText } from "./fixround.mjs";
import { resolveAutoShare } from "./abscale.mjs";
import { floorRoute, parseBuilderRouting, provisionalRoute, routeBuilder, shouldEscalate } from "./routing.mjs";
import { makeTurnBudget, TURN_BUDGET_DEFAULTS, scaledExtra, laneSize, recoverySize, wrapupGrant, budgetDigest } from "./budget.mjs";
import { pendingPitfall, pitfallRecord, foldPitfalls, selectPitfalls, failureLog } from "./pitfalls.mjs";
import { unjustified } from "./enumerating.mjs";
import { applyEnumerating, enumeratingTestCommand, renameDuplicates, verifyApplied } from "./mechfix.mjs"; // #5348
import { settleNonMembers } from "./nonmembers.mjs"; // #6656
import { addLaneWorktree, materializeExcluded, restoreMissingTracked, DEFAULT_SPARSE_MAX_KB, isSpawnError, repoMissing } from "./worktree.mjs";
import { ceilingEnv, listedWorktree } from "./laneconfine.mjs";
import { claimWarm, refillWarm, warmTreeCount, NO_HOOKS } from "./warmtree.mjs";
import { ciSignal, cancelDecision, eventLog } from "./ci-watch.mjs";
import { classifyCiFailure } from "./ci-classify.mjs";
import { parseVerify, runCiVerify, collectFailedLogs, capLogs, VERIFY_MODES, VERIFY_CHECK_NAME, verifyReport, ciGate, rerunFailedOnce, rerunTarget, splitFlaky, cancelSuperseded } from "./verify.mjs";
import { realInfraAdvisories, addRealInfraRow } from "./realinfra.mjs";
import { e2eSpecs, e2eWanted, uiInteractiveChanged, ownFailures, runE2eGate, fakedPaths, NO_TRIGGER } from "./e2e.mjs";
import { transferToEpic, AWAITING_LABEL, shipGuard, closeGuard } from "./acceptance.mjs";
import { laneBackendId } from "./limits.mjs";
import { openRotator, rotatorRetry } from "./rotator.mjs";
import { poolExhausted, exhaustedDeferral, quotaFacts } from "./quota.mjs"; // #5236
import { watchAccount } from "./account-watch.mjs"; // #5268
import { SPLIT_LABEL } from "./refactor.mjs";
import { writeHeavyShims, sumWaits, isHeavyProcess } from "./heavy.mjs";
import { priorityFromLabels } from "./sched.mjs";
import { applyArmOverrides } from "../experiment.mjs";
import { builderTierDecision, contextualDecision, experimentDecision, terminalFields } from "./decision-log.mjs"; // #6421
import { contextOf, decideContextual, readOutcomes } from "./contextual.mjs"; // #6423
import { parseExploreConfig, explorerAgents, explorePlanRule, exploreBuildRule } from "./explore.mjs";
import { normaliseFacts, renderFactsRecord, FACTS_MARKER } from "./facts.mjs";
import { readDecisionIndex, withDecisionRows, recordDecisions } from "./decisions.mjs";
import { seamFailures } from "./seam.mjs"; // #5338
import { notifyConsumers } from "./interfaces.mjs"; // #5338
import { normaliseInvalidation, epicOf, fileAmendment, REPLAN_MARKER } from "./replan.mjs";
import { claimSurfaces, parseSharedSurfaces, generatorNote } from "./surfaces.mjs";
import { parseContextPackConfig, resolveContextMode, parentOf, contextArm, contextPackFor, renderContextRecord, laneType, priorAttempts, linkStateStamp, stateOf } from "./context.mjs";
import { isExternalKill } from "./hostkill.mjs";
import { classifyUntypedBlock, blockAction, blockEscalationTask } from "./blockladder.mjs"; // #6425
import { buildResumeDigest } from "./resume.mjs";
import { parsePredicate, evalPredicate, premiseAnnotation, registerAsk, registryPkgVersion, closedEdgeNote, onlyAsk, fileRemainder } from "./needs-human-premise.mjs";
import { lightEligibility } from "./light.mjs";
import { investigationPlanPrompt, fastForwardSource, parseTriage, fastForwardEligibility, fastForwardEvent, skippedStages, skippedLine, investigationOnlyPrompt, contractStepPrompt, TRIAGE_FILE, FF_BUILD_LEAD } from "./fastforward.mjs"; // #5426
import { untrackToolState, unstageToolState, isToolState, clearLaneScratch, dropOversize, maxFileBytes } from "./toolstate.mjs";
import { pickSalvage } from "./salvage-resume.mjs";
import { makePostRun } from "./postrun.mjs";
import { ensureSignedOff, salvageBranch, dropSalvageTracking } from "./signoff.mjs";
import { reconcileCheckpoints } from "./checkpoint-reconcile.mjs";
import { guardStagedDeletions, deletionEvidence, maxForeignDeletions } from "./delguard.mjs";
import { createLedger, flattenPhases, overheadStats } from "./phaseledger.mjs";
import { DEFAULT_CATALOG_SOURCES, deriveCatalog, mergeRecipes, rewriteMissed, isDriftFailure, rewriteSubprojectVenv, deriveTestEnvMap, rewriteToCiEnv } from "./validate-catalog.mjs";
import { holderGone } from "./liveness.mjs";
import { runLaneAudit, buildStamp, forgeYamlHash } from "./lane-audit.mjs"; // #6076
import { classifyWithLlm } from "./lane-audit-llm.mjs"; // #6079
import { makeGapAuditor, parseGapConfig } from "./lane-audit-gap.mjs"; // #6078
import { parseForgeYaml } from "../forge-utils.mjs";
import { planStale, stackedBaseBlock, validStackedOn, cascadeDecision, invalidatedChecks } from "./stacking.mjs";
import { runLightStep, runLightTests, lightBuildPrompt, upgradeNote, renderLiteReceipt } from "./lightlane.mjs";
import { parseThinConfig, runThinStep, thinBuildPrompt, thinContract, probeCommand, snapshotProbeDir, sealProbeDir, issueClass, testerPrompt, parseManifest, trustedIssueText, THIN_TESTER_SYSTEM, runThinGate, readThinArtifact, renderThinArtifactParts, adjudicatePrompt, parseRuling, makeStuckDetector, chargeChecks } from "./thin.mjs"; // #6767: lean.lane_mode / thin_*; #6768: the thin lane step; #6769: merge gate, adjudicator, FORGE:THIN_PROBES

import { stampBody } from "./origin-stamp.mjs";
import { mergeRefusal } from "./merge-refusal.mjs"; // #7029
import { bindOutcome, bindDeclared } from "./outcomestate.mjs"; // #6654
import { issueAssociation } from "./gh-assoc.mjs"; // #6756
import { parseOutcomeSection, darkMerge, diagnosticsOnly } from "./outcomecheck.mjs"; // #6739
import { keptMarkerSatisfied, mergeLiveMarker } from "./suspend-marker.mjs"; // #6400
import { mergeCloses, awaitingReleaseNote, AWAITING_RELEASE_MARKER } from "./merge-close.mjs"; // #6973
/**
 * #4267: what a recovery lane does per code. Codebase-agnostic: the repo's own checks and logs only. Keys stay in step
 * with RECOVERABLE_CODES (bin/engine/outcome-codes.mjs); recovery.test.mjs checks it (#4298).
 */
export const RECOVER_HOW = Object.freeze({
  [OUTCOME_CODES.CI_RED]: "the PR's required checks failed. Read the failed checks' logs (`gh run view <run-id> --log-failed`, or the repo's declared check commands), fix the causes, re-run those checks locally and push new commits only (never rewrite history)",
  [OUTCOME_CODES.BASE_CONFLICT]: "the PR conflicts with origin/BASE. Merge origin/BASE, resolve every conflict keeping both sides' intent, re-run the validate commands and push new commits only",
  [OUTCOME_CODES.BUILDER_BLOCK_UNTYPED]: "an earlier run escalated an in-scope technical choice. Do not block on it: pick the option most consistent with the issue, the repo's conventions and prior merged decisions, and name the alternative you did not take in your summary",
  [OUTCOME_CODES.CONTRACT_INVALID]: "the issue was edited while the earlier run planned, or its requirement quotes did not match the issue text. Plan against the current issue text and quote each requirement verbatim from it",
  [OUTCOME_CODES.BUDGET_EXCEEDED]: "an earlier run spent the implement turn budget for this issue's size; its digest is in the earlier run's detail and the branch holds its checkpointed work. Continue from the checkpoint against the frozen contract without starting over; if the remaining work cannot fit the budget, stop with a typed split-required block naming the sub-issues instead of grinding",
  [OUTCOME_CODES.CONTRACT_INVALID_COMMAND]: "a frozen validate command was rejected by its runner's CLI (vitest 3 rejects -q). The change may already be correct: rerun the validate with the runner's own flags (vitest: --reporter=dot) and amend the command, do not rewrite the deliverables",
  [OUTCOME_CODES.CONTRACT_POLICY_CONFLICT]: "frozen test paths conflict with the repo test-naming (lane-checks) policy. Map each requirement id to a behaviour-named compliant path, record the mapping in the review table and continue; this is not a product-decision",
  [OUTCOME_CODES.ENV_TOOL_MISSING]: "a validate command could not run because the host lacks the tool or module named in the earlier run's detail; the change may already be correct. Do not edit the deliverables for it and never install anything globally: run the same check through the repo's own toolchain (its virtualenv, lockfile-pinned runner or package scripts), record that exit under the same validate id and name the command you used in your summary",
  [ENV_VALIDATE_PLACEMENT]: "an earlier run in a remote sandbox saw a frozen validate command fail; this host is a different environment (Docker, browsers, network, repo-local services). Rerun the frozen command unchanged here and record its real exit under the same validate id; change the deliverables only if it fails here too, and never substitute or narrow it for an environment gap",
  [ENV_VALIDATE_TIMEOUT]: "a validate command timed out (exit 124) on the engine's rerun, even after one longer retry: host load, not a failed check; the change may already be correct. Do not edit the deliverables for it: run the same command narrowed to the changed files (or through the repo's own cached toolchain) with a longer timeout, record that exit under the same validate id and name the command in your summary",
  [OUTCOME_CODES.ENV_CAPABILITY_DOCKER]: "the earlier run's validate command needed a Docker daemon or image the sandbox lacked; this placement has Docker (or the validate is deferred to CI by a FORGE:DECISION). Re-run the checks here and fix only real failures; never stub out the container the test needs",
  [OUTCOME_CODES.ENV_CAPABILITY_REMOTE]: "the earlier run ran in a remote sandbox that lacks a host-only capability (SOPS/age key, ops credentials, read-only prod monitor SSH); this host has it. Do the work that needed it now, with the host's own tools and credentials, and never print or commit a secret in the clear",
  [OUTCOME_CODES.CONFORMANCE_UNIMPLEMENTED]: "an earlier run's conformance check found a requirement or validate command not done after one builder resume; the branch holds its work. For each named gap deliver the requirement against the frozen contract, adding any file it needs as an `add-deliverable` amendment, and re-run the validate commands",
  [OUTCOME_CODES.CONFORMANCE_OMISSION]: "an earlier run's review found a requirement the change left out or narrowed after one builder resume; the branch holds its work. For each named gap either deliver the requirement (adding any needed file as an `add-deliverable` amendment) or, when the clause is optional, unquantified or outside the issue's acceptance criteria, record an `add-requirement` / `defer` amendment with a why so the engine files a tracked follow-up instead of stopping",
  [OUTCOME_CODES.CONFORMANCE_UNJUSTIFIED_DEFERRAL]: "an earlier run deferred a requirement without a sufficient why after one builder resume; the branch holds its work. An in-lane engineering deferral (bucket new-issue or none) must be delivered, never deferred (#5207). For each other named gap either deliver the requirement (adding any needed file as an `add-deliverable` amendment) or, when the clause is optional, unquantified or outside the issue's acceptance criteria, record a `defer` amendment with a concrete why so the engine files a tracked follow-up instead of stopping",
  [OUTCOME_CODES.CONFORMANCE_REGRESSION]: "an earlier run's review found a regression (a compile, type or test failure the diff introduced, e.g. a removed symbol still referenced) that stayed after the builder resume rounds; the branch holds its work. Re-plan from the frozen contract: fix each named failure in the code and re-run the validate commands",
  [OUTCOME_CODES.CONFORMANCE_SCOPE_CREEP]: "an earlier run changed files no deliverable names after the builder resume rounds; the branch holds its work. Re-plan from the frozen contract: revert each unnamed file or add it as an `add-deliverable` amendment with a why",
  [OUTCOME_CODES.REVIEW_COVERAGE_LOW]: "an earlier run adopted a large PR whose review read too few of its changed files; the branch holds the work. Do not rewrite it: review every changed file the earlier pass skipped (shard by file group), fix only confirmed defects with a regression test, re-run the validate commands and push new commits only",
  [OUTCOME_CODES.ENV_REPRO_UNRUNNABLE]: "the repro harness could not run the contract's repro_test on head (timeout, missing runner or dependencies); the change may already be correct. Do not edit the deliverables or stub dependencies for it and never install anything globally: run the repro command through the repo's own toolchain and installed dependencies, and when it cannot run in this checkout, fix the repro_test command (not the code) so it does",
});
/** #5644: review/conformance findings a builder can fix itself (code, test, deferral or scope gaps); an empty set is not fixable. */
const BUILDER_FIXABLE = [OUTCOME_CODES.CONFORMANCE_REGRESSION, OUTCOME_CODES.CONFORMANCE_UNIMPLEMENTED, OUTCOME_CODES.CONFORMANCE_OMISSION, OUTCOME_CODES.CONFORMANCE_UNJUSTIFIED_DEFERRAL, OUTCOME_CODES.CONFORMANCE_UNTRACKED_DEFERRAL, OUTCOME_CODES.CONFORMANCE_SCOPE_CREEP, OUTCOME_CODES.CONFORMANCE_PRESERVE_VIOLATED];
export function builderFixable(failures) {
  const list = Array.isArray(failures) ? failures : [];
  return list.length > 0 && list.every((f) => BUILDER_FIXABLE.includes(f?.code));
}
/** #5168: retry-in for a `backend.auth` deferral; the batch holds the account for it (an operator `--set-env` fix runs under a new identity). */
const AUTH_RETRY_SECONDS = 900;
/** #5762: retry-in for a `backend.cli_failed` deferral (transient, not an account condition). */
const CLI_FAILED_RETRY_SECONDS = 120;
/** #6105: a builder session the API cut short (terminal_reason api_error and kin) is resumed by id after these backoffs; past them the lane defers (backend.cli_failed), never the breaker. */
export const API_RESUME_BACKOFF_MS = Object.freeze([20_000, 60_000, 180_000]);
const API_RESUME_PROMPT = "Your previous turn was cut off by a transient API error (not by anything you did). Nothing you committed or wrote in the worktree was lost. Continue the task exactly where you left off; do not start over and do not redo finished work.";
/** #5762: the account number (digits only) a lane used: the rotator's capture, else TOKENBATON_ACCOUNT / CLAUDE_CONFIG_DIR `.claude-<n>`; null when unknown. */
export function laneAccountNumber(env = process.env, account = null) {
  if (account != null && /^\d+$/.test(String(account))) return String(account);
  if (/^\d+$/.test(env?.TOKENBATON_ACCOUNT ?? "")) return env.TOKENBATON_ACCOUNT;
  const m = /[\\/]\.claude-(\d+)[\\/]?$/.exec(env?.CLAUDE_CONFIG_DIR ?? "");
  return m ? m[1] : null;
}
/** #5762: the CLI result/is_error text and account carried on a deferral and its RUN_TERMINAL. */
function cliDeferFacts(e, account) {
  const acct = laneAccountNumber(process.env, account);
  return { ...(e?.cliResult != null ? { cliResult: e.cliResult } : {}), ...(typeof e?.cliIsError === "boolean" ? { cliIsError: e.cliIsError } : {}), ...(acct ? { account: acct } : {}) };
}
function cliDetail(e, account) {
  const acct = laneAccountNumber(process.env, account);
  return ` [${acct ? `account ${acct}; ` : ""}is_error=${e?.cliIsError ?? "?"}; result=${e?.cliResult != null ? JSON.stringify(e.cliResult) : "none"}]`;
}
/** #4323/#4334: precheck failure codes that are environment errors (state "environment"), never a builder resume. */
const ENV_CODES = Object.freeze([OUTCOME_CODES.ENV_TOOL_MISSING, OUTCOME_CODES.ENV_REPRO_UNRUNNABLE, ENV_VALIDATE_TIMEOUT, OUTCOME_CODES.CONTRACT_INVALID_COMMAND]);
export const DEFAULT_REVIEWER_MODEL = "claude-sonnet-5-5";
/** forge.yaml engine.conformance: "shadow" (default) posts and logs the gate's verdict without enforcing it; "enforce" blocks on it. */
export const CONFORMANCE_MODES = Object.freeze(["shadow", "enforce"]);
/**
 * In shadow mode only what the previous two-question reviewer blocked on still blocks: a requirement not done, a regression
 * (precheck form: SHADOW_PRE_BLOCKS). A review without usable rows never merges either.
 */
const SHADOW_BLOCKS = [OUTCOME_CODES.CONFORMANCE_UNIMPLEMENTED, OUTCOME_CODES.CONFORMANCE_REGRESSION, OUTCOME_CODES.CONFORMANCE_UNJUSTIFIED_DEFERRAL]; // #5207: an engineering deferral is undelivered work
/**
 * Precheck failures that block in shadow mode too (#4160): every precheck or amendment failure coded
 * conformance.unimplemented (a validate command that failed or has no recorded result, a deliver requirement reported as
 * not done, an invalid amendment) or conformance.regression, the same codes a review blocks on, and unexempted growth of an
 * over-threshold file (maintenance.hotspot_growth, forge#4195). Scope creep stays recorded-only.
 */
const SHADOW_PRE_BLOCKS = [...SHADOW_BLOCKS];
/** #4395: cap on the engine.lane_instructions file; a larger one is not slim and falls back to CLAUDE.md. */
export const LANE_INSTRUCTIONS_MAX_BYTES = 16384;
/** forge.yaml engine.review_incomplete (#4160): "needs-human" (default), or "degraded": in shadow, merge an incomplete review with a review-degraded label and a tracked follow-up. */
export const REVIEW_INCOMPLETE_MODES = Object.freeze(["needs-human", "degraded"]);
export const REVIEW_DEGRADED_LABEL = "review-degraded";
const UNUSABLE_REVIEW_CODES = { "review.unparseable": OUTCOME_CODES.REVIEW_NO_VERDICT, "review.incomplete": OUTCOME_CODES.REVIEW_INCOMPLETE, "review.inconsistent": OUTCOME_CODES.REVIEW_INCONSISTENT };
export const REGISTER_MARKER = "FORGE:WORK-ON"; // alias marker carried by the FORGE:TRAJECTORY comment
const num = (v) => (Number.isFinite(v) ? v : null);
/** #5734: the needs-human text when a recorded production failure blocks an already-fixed/invalid close. */
const prodFailNote = (verdict, f) => `Builder reported "${verdict}", but a trusted comment records the fix failing in production (${f.why}${f.url ? `: ${f.url}` : ""}), so the issue is not closed automatically: a merged ancestor is no evidence for a production outcome.\n\n> ${f.excerpt}`;
export const MAX_SUBISSUES = 8;
/** #4266: required checks with no rollup entry this long into a CI wait on a MERGEABLE PR log CI_NOT_STARTED (once per wait). */
export const CI_NOT_STARTED_GRACE_MS = 10 * 60 * 1000;
/** 12-hex sha256 of the canonical contract JSON text (renderContract embeds the same text). */
export const contractHash = (text) => createHash("sha256").update(String(text)).digest("hex").slice(0, 12);
/**
 * #5811: why a frozen contract read back from the issue cannot be reused, or null. A changed issue scope (#4265) or a
 * different recorded base is stale. Without a branch to resume (a recovery that ended before its first commit) only a
 * contract that records both the scope and the base it was planned on is reused; a legacy one re-plans as before.
 */
export function reuseStale({ fc, scopeHash, lane, resumed, gone = [] }) {
  if (fc.base && fc.base !== lane) return `base ${fc.base} -> ${lane}`;
  if (!resumed && !(fc.scope && fc.base)) return "no branch to resume and the contract records no issue scope or base";
  if (fc.scope) return fc.scope !== scopeHash ? `issue scope ${fc.scope} -> ${scopeHash}` : null;
  return fc.humanAfter ? "a human comment was posted after it" : gone.length ? `quote(s) no longer in the issue: ${gone.join(", ")}` : null;
}

/**
 * #4385: siblings that declare a shared file (a barrel, union type, shared fixture, index doc) would conflict after the
 * first merges; each later sub-issue gets an edge to every earlier one it shares a file with and does not already reach
 * through its dependsOn. Mutates dependsOn; returns the added edges [{from, to, files}]. No `files`: no edge.
 */
export function serializeShared(subs) {
  const added = [], reach = [];
  subs.forEach((s, j) => {
    for (let i = j - 1; i >= 0; i--) { // nearest first: a chain, not a fan-in
      const shared = (s.files ?? []).filter((f) => (subs[i].files ?? []).includes(f));
      const r = new Set(s.dependsOn.flatMap((k) => [k, ...reach[k]]));
      if (shared.length && !r.has(i)) { s.dependsOn.push(i); added.push({ from: j, to: i, files: shared }); }
    }
    reach[j] = [...new Set(s.dependsOn.flatMap((k) => [k, ...reach[k]]))];
  });
  return added;
}

/**
 * Typed builder block (#4124), from result.json `block`. Returns {kind:"dependency", issues} | {kind:"split", subissues}
 * | {kind:"human", why} | {kind:"untyped", problem}. Only `human` with an allowed reason may end as needs-human.
 */
export function classifyBlock(result, issue) {
  const b = result?.block;
  if (!b || typeof b !== "object" || Array.isArray(b)) return { kind: "untyped", problem: "it has no typed \"block\" object" };
  if (b.kind === "dependency") {
    const issues = [...new Set((Array.isArray(b.issues) ? b.issues : []).map((x) => Number(String(x).replace(/^#/, ""))))].filter((n) => Number.isSafeInteger(n) && n > 0 && n !== Number(issue));
    return issues.length ? { kind: "dependency", issues } : { kind: "untyped", problem: "the dependency block names no other issue number" };
  }
  if (b.kind === "split-required") {
    const subs = (Array.isArray(b.subissues) ? b.subissues : []).filter((x) => x && typeof x.title === "string" && x.title.trim() && typeof x.body === "string");
    if (!subs.length) return { kind: "untyped", problem: "the split-required block lists no sub-issues with a title and body" };
    if (subs.length > MAX_SUBISSUES) return { kind: "untyped", problem: `the split-required block lists ${subs.length} sub-issues (at most ${MAX_SUBISSUES})` };
    const gate = splitGate({ ...b, subissues: subs }); // #4396: disjoint parts or over the size budget; else one lane
    if (!gate.ok) return { kind: "untyped", problem: gate.problem };
    const subissues = subs.map((x, i) => ({ title: x.title.trim(), body: x.body,
      dependsOn: [...new Set((Array.isArray(x.depends_on) ? x.depends_on : []).filter((j) => Number.isInteger(j) && j >= 0 && j < i))],
      ...(Array.isArray(x.files) ? { files: [...new Set(x.files.filter((f) => typeof f === "string").map((f) => f.trim().replace(/^\.?\/+/, "")).filter(Boolean))] } : {}) }));
    return { kind: "split", rationale: gate.rationale, subissues, serialized: serializeShared(subissues) };
  }
  if (b.kind === "design-invalidated") { // #5342
    const inv = normaliseInvalidation(b, issue);
    return inv ? { kind: "design-invalidated", ...inv } : { kind: "untyped", problem: "the design-invalidated block names no decision or no why" };
  }
  if (b.kind === "human") {
    const remainder = (Array.isArray(b.remainder) ? b.remainder : []).filter((x) => x && typeof x.title === "string" && x.title.trim() && typeof x.body === "string").slice(0, MAX_SUBISSUES).map((x) => ({ title: x.title.trim(), body: x.body })); // #4730
    if (b.why === "product-decision" && describesUnrunnableCommand(`${result?.summary ?? ""} ${b.reason ?? ""} ${b.detail ?? ""}`)) { // #4857
      return { kind: "untyped", problem: "an unrunnable validate command is an environment defect, never a product-decision: run an equivalent through the repo's toolchain and record the equivalent command in the contract only if it was probed at freeze" };
    }
    return HUMAN_BLOCK_REASONS.includes(b.why) ? { kind: "human", why: b.why, ...(remainder.length ? { remainder } : {}) }
      : { kind: "untyped", problem: `"${String(b.why ?? "").slice(0, 80)}" is not a human-only reason (${HUMAN_BLOCK_REASONS.join(", ")})` };
  }
  return { kind: "untyped", problem: `block kind "${String(b.kind ?? "").slice(0, 40)}" is unknown` };
}

/**
 * Never a branch-deletion target (#4179): anything but the issue's own `feat/issue-<n>-lean`, and never main, master,
 * staging, the lane, forge.yaml's default/staging branch, `milestone/*` or a default branch of the repo.
 */
export function isProtectedLaneBranch(b, { issue, lane = null, branches = {}, defaults = [] } = {}) {
  if (typeof b !== "string" || b !== `feat/issue-${issue}-lean`) return true;
  return ["main", "master", "staging", lane, branches?.default, branches?.staging].includes(b) || /^milestone\//.test(b) || isDefaultLane(b, defaults);
}

/** #5205: cap on `cs-cred claude --limited` relaunches of one phase in a sandbox. */
export const SANDBOX_CRED_RETRIES = 8;
/** Epoch ms of the pool credential relay's `resets at <ISO>` (every router login full), or null for any other text (an account's own limit). */
export function poolFullReset(text) {
  const m = /^(?:at\s+)?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z)\s*$/.exec(String(text ?? "").trim());
  const t = m ? Date.parse(m[1]) : NaN;
  return Number.isFinite(t) ? t : null;
}
const defaultCredExec = (args) => {
  const r = spawnSync("cs-cred", args, { encoding: "utf8", timeout: 30000, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  return { status: r.error ? null : r.status, stderr: String(r.stderr ?? "") };
};

/**
 * @param {object} o
 * @param {number} o.issue
 * @param {string} o.repo            "owner/repo"
 * @param {string} [o.lane]          requested lane: an assertion checked against the lane resolved from the issue (#4125)
 * @param {boolean} [o.laneOverride] accept a requested lane that differs from the resolved one (never the default branch)
 * @param {object} [o.branches]      forge.yaml branches {default, staging, featurePattern} (lane.mjs readBranches)
 * @param {string} o.cwd             main checkout (worktrees are added from here)
 * @param {string} o.dir             run-log dir
 * @param {object} o.io              injected effects: gh, git, runner, waitCiGreen, transitionLabel, fs, projector?, now?, sleep?
 * @param {string} [o.builderModel]  default: CLI default
 * @param {string} [o.reviewerModel] default claude-sonnet-5-5
 * @param {string} [o.fixModel]     model of fresh fix-round sessions (#4363, forge.yaml lean.fix_model); default the reviewer model
 * @param {object} [o.builderRouting] forge.yaml lean.builder_routing/builder_mid_model (#4394): {mode: on (default)|off, midModel}
 * @param {object|string} [o.ci] forge.yaml ci block or bare `fail_fast` policy (#5692): `deterministic` cancels the run on a downstream-class CI event; default off
 * @param {string} [o.followupsDefaultMilestone] forge.yaml followups.default_milestone (#4664): milestone of deferred follow-ups whose parent's milestone has shipped and has no next one
 * @param {{host?: number, owner?: number, postDeploy?: number}} [o.ledgers] forge.yaml orchestrate.ledgers (#6801): pins one living ledger issue per category
 * @param {number} [o.ownerTracker] forge.yaml orchestrate.owner_tracker (#6339): external, ops and host follow-ups append to this issue, never a per-batch one
 * @param {number} [o.postdeployRollup] forge.yaml orchestrate.postdeploy_rollup (#6339): post-deploy follow-ups append to this issue
 * @param {string} [o.followupsRollupLabel] forge.yaml followups.rollup_issue_label (#5078): a repo's own open issue with this label is the post-deploy rollup when no marked one is open
 * @param {string} [o.sequenceRegenerate] forge.yaml lean.sequence.regenerate (#4386): snapshot generator for a schema-changing renumbered migration
 * @param {object} [o.baseMerge] forge.yaml lean.base_merge_* (#4588): {unionGlobs, jsonGlobs, generatedGlobs, generatedCommand} for deterministic base-merge conflict resolution
 * @param {number} [o.ciMaxMinutes]  remote-CI wait budget (default 360); exhaustion is NOT needs-human
 * @param {"shadow"|"enforce"} [o.conformance] conformance gate mode (default shadow)
 * @param {"off"|"report"} [o.conformanceMutation] forge.yaml engine.conformance_mutation (#4913): rerun each evidence test with the change reverted; a survivor is conformance.mutation_survived (shadow unless conformance_kinds enforces it)
 * @param {Record<string,"enforce"|"shadow">} [o.conformanceKinds] forge.yaml engine.conformance_kinds: a failure code's own mode (enforce blocks, shadow is recorded only); others follow `conformance`
 * @param {"needs-human"|"degraded"} [o.reviewIncomplete] shadow only: what an incomplete review after the re-ask does (default needs-human)
 * @param {object} [o.reviewTrigger] forge.yaml review.trigger/risk_paths (#4273): {mode: shadow (default)|enforce|off, riskPaths: globs,
 *                                   enforceDomains: review.enforce_domains (#5099), a touched listed domain makes the lane enforce}
 * @param {object} [o.verifier]      forge.yaml review.verifier/verifier_model (#4397): {mode: off (default)|shadow|enforce, model}
 * @param {object} [o.verify]        forge.yaml verify (verify.mjs parseVerify): mode local (default) | ci | hybrid (#4167)
 * @param {object} [o.precheck]      {commands, maxMinutes}: forge.yaml learned.test_commands, run in the worktree before the PR (#4240);
 *                                   maxMinutes: lean.precheck.max_minutes, the round budget (#4331, else verify.precheck_total_seconds)
 * @param {boolean} [o.closeParent] forge.yaml decomposition.close_parent (#3736): close a decomposed parent at decomposition (default false)
 * @param {"off"|"prefer"} [o.reproTest] forge.yaml lean.repro_test (#4271): prefer (default) freezes a red-green repro_test on bug lanes; off is today's contract
 * @param {object} [o.refactorModule] refactor:split step module (default ./refactor.mjs; injectable for tests, #4211)
 * @param {number} [o.splitMaxLines] refactor:split moved-line budget per PR (default 4000); the rest becomes a chained issue (#4211)
 * @param {object} [o.testRunners] forge.yaml verification.test_runners (#4857): {path prefix: runner command prefix}
 * @param {string} [o.toolchainOverride] forge.yaml env.toolchain: "<pm>@<x.y.z>" or "off" (#4163)
 * @param {string} [o.envSetup]      forge.yaml env.setup: run once per fresh worktree before the builder (#4163)
 * @param {string} [o.laneInstructions] forge.yaml engine.lane_instructions (#4395): repo-relative file appended to fresh sessions instead of CLAUDE.md
 * @param {number} [o.sparseMaxKb]   forge.yaml env.sparse_max_kb: tracked blobs >= this many KB stay out of the lane checkout (default 1024; 0 = off, #4221)
 * @param {object} [o.hostCaps]      {hostCapabilities, hostCapabilityPatterns}: forge.yaml execution.host_capabilities (#4542); a remote credentials block naming one is env.capability_remote
 * @param {string[]} [o.relayCaps]   capabilities the dispatching host relays to this sandbox (#4778, env CS_RELAY_CAPS): no env.capability_remote end before building for them
 * @param {object} [o.placement]     {where: local|remote, reason, mode}: the dispatcher's lane placement (#4256), kept in FORGE:STATE
 * @param {object} [o.explore]       {mode: on|off, model}: forge.yaml lean.explore / lean.explore_model (#4391, default off): the explorer subagent
 * @param {object} [o.contextPack]   {mode: shadow|on|off, sources, bytes, days}: forge.yaml engine.context_pack* (#4275, default on)
 * @param {object} [o.recover]       {code, attempt, final}: a batch recovery lane (#4267) for a mechanical needs-human; removes the label,
 *                                   posts FORGE:DECISION and resumes the open PR on the rerun path with a recovery note. `final`
 *                                   (default true) is false when the runner may launch another attempt: the lane then never relabels (#4302)
 */
/**
 * #5836: the post-merge steps shared by the lane and the merge train: close the issue as completed, then (label) `workflow:merged` and (branch) delete the lane branch on origin. All best effort.
 * #6973: `close: false` (a merge into a non-default branch, merge-close.mjs) skips the close and keeps the rest: the issue stays open with `workflow:merged` until the live reconcile closes it.
 */
export async function closeMergedIssue({ gh, repo, issue, label = true, branch = null, outcome = null, close = true }) {
  if (close) {
    const acc = await closeGuard({ io: { gh }, repo, issue }); // #6493: an epic of a gated milestone stays open until its journeys pass
    if (!acc.ok) return { closed: false, reasons: acc.reasons };
    try { await gh(["issue", "close", String(issue), "-R", repo, "--reason", "completed"]); } catch { /* the issue stays open for the sweep */ }
  }
  if (label) {
    await clearPipelineLabels({ gh, repo, issue });
    try { await gh(["issue", "edit", String(issue), "-R", repo, "--add-label", "workflow:merged"]); } catch { /* best effort */ }
  }
  if (outcome) await bindOutcome({ gh, repo, issue, ...outcome }); // #6654: outcome:pending when the issue names a baseline check; best effort
  if (branch) { try { await gh(["api", "-X", "DELETE", `repos/${repo}/git/refs/heads/${branch}`]); } catch { /* already gone */ } }
}

export async function runCore(o) {
  let probesState = null; // #6713: the frozen acceptance probes (verify.probes shadow|enforce)
  const armed = applyArmOverrides(o, o.issue); o = armed.options; // #5206: the arm's overrides shape the lane before any config is parsed
  o = { ...o, io: resolvingIo(o.io, { exists: existsSync, checksCli: CHECKS_CLI, forgedockCli: FORGEDOCK_CLI }) }; // #5727: every executed command names this install's forgedock entry points
  const ghMeter = makeGhMeter(), ghBudgetAtStart = o.io?.ghBudget?.stats?.() ?? null; // GH_CALLS: this lane's gh calls by kind (requested) next to what reached GitHub
  if (typeof o.io?.gh === "function") { const rawIo = o.io; o = { ...o, io: new Proxy(rawIo, { get: (t, k, r) => (k === "gh" ? ghMeter.wrap(Reflect.get(t, k, r).bind(t)) : Reflect.get(t, k, r)) }) }; }
  const { issue, repo, lane: requestedLane = null, laneOverride = false, branches = {}, cwd, dir, io, builderModel = null, reviewerModel = DEFAULT_REVIEWER_MODEL, fixModel = null,
    flowMode = "off", toolchainOverride = null, testRunners = null, coupledFiles = null, validateRecipes = null, validateRegenerate = null, validateCatalogSources = null, routeReachability = null, docsConfig = null, launchSurfaces = null, outcomeEvidenceConfig = null, ciBudget = null, pagesConfig = null, designConfig = null, prodParity = null, envSetup = null, ciMaxMinutes = 360, mergeTrain = "off", holdMergesDuringReleaseCi = true, conformance = "shadow", conformanceKinds = null, conformanceMutation = "off", reviewIncomplete = "needs-human", reviewShardFiles = 40, reviewMinCoverage = 0.8, reproTest = "prefer", reproQuality = "shadow", closeParent = false, maxRequirements = DEFAULT_MAX_REQUIREMENTS, mergeWait = "required", maxSessionLimitPauses = DEFAULT_MAX_SESSION_LIMIT_PAUSES, cliIdleMinutes = 15, cliMaxMinutes = 180, cliBusyMinutes = 45, contextCeilingTokens = null, contextWindowShare = WINDOW_SHARE, contextRestartCostUsd = RESTART_COST_USD, contextCeilingBySize = null, routeHandoffTokens: routeHandoffCfg = null, splitPlan = false, turnBudgets = null, issueCaps = null, laneLimits = null, maxMergeRetries = 5, contractMaxCorrections = 3, reviewMaxResumes = 3, sessionLimitMaxWaitMs = DEFAULT_SESSION_LIMIT_WAIT_MS, contextWaitSeconds = 5, onProgress = () => {}, emitTelemetry = null, random = Math.random } = o;
  // #6207: one builder session by default. The plan session is always resumed by the build (no digest restart); `engine.split_plan: true` restores the
  // two-session path, where a plan above engine.route_handoff_tokens (default 40000) hands the build a digest. An explicit route_handoff_tokens wins.
  const routeHandoffTokens = routeHandoffCfg ?? (splitPlan === true ? 40000 : 0);
  const now = io.now ?? (() => Date.now());
  const rotator = io.rotator !== undefined ? io.rotator : openRotator({ kind: o.accountRotator }); // #5094
  // #5205: a rotator with pick() relaunches a limited phase pinned to another account; lane-level rotations and limited accounts
  const smartRotator = Boolean(rotator) && typeof rotator.pick === "function";
  let laneRotations = 0;
  const laneLimited = new Map(); // account -> until epoch ms
  const rotationFacts = () => ({ rotations: laneRotations, limited: [...laneLimited].map(([account, until]) => ({ account, until })) });
  // #5205: in a sandbox (CS_CRED_BASE) a usage limit is reported with `cs-cred claude --limited`, which hands the next login
  const sandboxCred = Boolean((io.env ?? process.env).CS_CRED_BASE);
  const credExec = io.credExec ?? defaultCredExec;
  const vcfg = { ...parseVerify({}), ...(o.verify ?? {}) };
  const learnedCommands = (Array.isArray(o.precheck?.commands) ? o.precheck.commands : []).map((c) => String(c ?? "").trim()).filter(Boolean);
  if (!VERIFY_MODES.includes(vcfg.mode)) vcfg.mode = "local";
  const remoteVerify = vcfg.mode !== "local";
  const triggerMode = TRIGGER_MODES.includes(o.reviewTrigger?.mode) ? o.reviewTrigger.mode : "shadow";
  const riskPaths = Array.isArray(o.reviewTrigger?.riskPaths) ? o.reviewTrigger.riskPaths : [];
  const enforceDomains = parseEnforceDomains(o.reviewTrigger?.enforceDomains ?? []); // #5099
  const verifierCfg = parseVerifierConfig(o.verifier ?? {});
  const routingCfg = parseBuilderRouting({ ...(o.builderRouting ?? {}), tier: o.builderModelTier, largeAb: o.builderLargeAb, largeAbMin: o.builderLargeAbMin, largeAbMax: o.builderLargeAbMax, largeAbStart: o.builderLargeAbStart, contextualMode: o.builderContextualMode, contextualFloor: o.builderContextualFloor, contextualMinSample: o.builderContextualMinSample, contextualHalfLifeDays: o.builderContextualHalfLifeDays }); // #6207: engine.builder_model_tier
  // #4394: the build's model tier, routed from the frozen contract; a failed validate round on the mid tier escalates once
  // #5810: before the contract, the pre-contract sessions run on a provisional route from the issue's own signals
  let route = null, escalated = false, preRoute = null;
  const laneModel = () => { const r = route ?? preRoute; return r?.tier === "mid" && !escalated ? r.model : builderModel; };
  const sleep = io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let lane = null, base = null, defaults = [], milestone = null; // set by lane resolution, before the lease
  // #4267: a batch recovery lane for a mechanical needs-human ({code, attempt, final}); #4302: only a final attempt relabels.
  const recover = o.recover && typeof o.recover.code === "string" ? { code: o.recover.code, attempt: Number.isInteger(o.recover.attempt) ? o.recover.attempt : 1, final: o.recover.final !== false } : null;
  // #5831 stacked lanes: `plan` plans a dependent (contract frozen, no build, no checkpoint); `stackPlanned` ({contractHash, baseSha}) is the plan a build lane reuses.
  const planOnly = o.plan === true;
  const stackPlanned = o.planned && typeof o.planned.contractHash === "string" && typeof o.planned.baseSha === "string" ? o.planned : null;
  // #5832 stacked lanes phase 2: `stackedOn` ({dependency, branch, sha}) builds on the dependency's PR-ready lane head and opens the PR on its branch.
  let stackedOn = planOnly ? null : validStackedOn(o.stackedOn);
  const cascadeLog = { kinds: [], costUsd: 0, ms: 0 }; // #5833: cascades of this stacked lane and what the rework cost
  let stackInvalidation = null; // #5833: {changedPaths} narrows postMergeGate to the checks the dependency's final diff invalidates
  let thinArtifactUrl = null; // #6769: the FORGE:THIN_PROBES comment of a thin lane; linked from its PR body
  const withLink = (body) => `${issuePrMarker(issue)}\n${body}${thinArtifactUrl ? `\n\n## Thin-path acceptance probes\nThe independent probes that gated this change, kept and dropped with their reasons: ${thinArtifactUrl}` : ""}`; // #5505: the issue → PR link GitHub does not record for a staging PR
  const closeBlockers = (reason, exceptPr = null) => openPrBlockingClose({ repo, io: { gh: ghw }, issue, reason, exceptPr }).catch(() => []); // #5505: fail open
  let branch = `feat/issue-${issue}-lean`; // #5469: an adopted PR's own head branch replaces it
  const wt = join(o.worktreeRoot ?? join(cwd, ".claude", "worktrees"), `lean-${issue}`);
  const t0 = now();
  let stageRep = null; // #6245: created once post() exists (below); each ledger transition updates the FORGE:STAGE line (<= 1 edit/min) and appends LANE_STAGE
  const phaseLedger = createLedger(now, "sandbox_start", t0, (p) => stageRep?.enter(p)); // #4908: where the lane wall time goes
  const usage = { cost_usd: 0, input: 0, output: 0, cache: 0 };
  const sessionCosts = new Map(); // #4407: session id -> last reported cumulative cost
  const stoppedCosts = new Map(); // #7056: session id -> estimated cost counted for stopped attempts the CLI has not reported yet
  let sessionId = null;

  let issueCap = null, lastBlocker = null; // #7033: the issue's cost and reviewer cap (makeIssueCap), set at intake when the caller passes issueCaps
  let ciVerifies = 0, ciMergeFixRounds = 0; // #6203: counted off the run-log events for the MERGE_LEDGER record
  const ev = (e) => { if (e?.event !== "LANE_STAGE") stageRep?.touch(); if (e?.event === "CI_VERIFY") ciVerifies++; else if (e?.event === "CI_FIX_ROUND") { if (e.trigger === "merge") ciMergeFixRounds++; } if (e?.event === "CONFORMANCE" && e.failures?.length) lastBlocker = `review ${e.state} (${[...new Set(e.failures)].join(", ")})`; return appendEvent(dir, issue, e, { repo }); }; // #4432: the run log is keyed by repo + issue
  const fixTrunc = (t) => ev({ event: "FIX_PROMPT_TRUNCATED", ...t }); // #6734
  const capLogsEv = (failures) => { const out = capLogs(failures); const d = out.reduce((a, f) => a + (f.dropped_chars ?? 0), 0); if (d) ev({ event: "CI_LOG_TRUNCATED", dropped_bytes: d, logs: out.filter((f) => f.dropped_chars).length }); return out; }; // #6734
  /** #5435: time one sandbox_start step (SANDBOX_STEP event + ledger sub-timing); the result and errors pass through. */
  const step = async (name, fn) => {
    const s0 = now();
    try { return await fn(); } finally { const ms = Math.max(0, now() - s0); phaseLedger.addStep("sandbox_start", name, ms); ev({ event: "SANDBOX_STEP", step: name, ms }); }
  };
  const expTag = armed.tag; // #4629: same arm for the whole run; #5206: plus the applied overrides
  let ctxKind; // #6423: issue kind of a contextual-router lane, carried on RUN_TERMINAL so later decisions can warm-start per context
  const decisionLog = []; // #6421: every DECISION_LOG of the lane, carried on RUN_TERMINAL and MERGE_LEDGER
  const emit = async (rec) => { try { await emitTelemetry?.({ ...rec, issue }); } catch { /* never fails a run */ } };
  if (expTag.arm && o.experiment) { try { const dec = experimentDecision(o.experiment, expTag.arm, o.issue); decisionLog.push(dec); ev(dec); await emit(dec); } catch { /* #6421 */ } }
  let ghCache = null; // #4507: the run's own gh HTTP cache (set once the run tmp dir exists)
  const authState = { refreshed: false }; // #4662: one token refresh at a time, shared by every gh call of the run
  const ghc = (args) => refreshAuthOnce(() => ghCacheRetry((env) => io.gh(args, env ? { env } : undefined), ghCache), { refresh: io.refreshAuth ?? runRefreshScript, state: authState });
  const sleepFn = io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  /** gh writes (comment, pr create, issue edit/close): retried for 5xx and secondary rate limits (#4114). */
  const ghw = (args) => retrying(() => ghc(args), { transient: GH_TRANSIENT_RE, attempts: 4, sleep: sleepFn, random });
  // #5825: every lane git call is confined to the lane worktree (discovery never walks up into the checkout around it),
  // and a write first asserts the lane folder is this repo's worktree; a refusal ends the lane engine-error, nothing written.
  const laneGitEnv = ceilingEnv(wt) ?? {};
  let confineRefusal = null;
  const GIT_WRITES = new Set(["add", "commit", "push", "rm", "mv", "reset", "checkout", "switch", "restore", "merge", "rebase", "cherry-pick", "revert", "am", "apply", "clean", "stash", "tag", "notes", "update-index"]);
  const confineError = () => Object.assign(new Error(confineRefusal), { engineCode: OUTCOME_CODES.ENGINE_ERROR, confined: false });
  async function assertConfined(at) {
    if (confineRefusal) throw confineError();
    if (!io.confine?.verify) return;
    if (io.fs?.exists && !(await io.fs.exists(wt))) throw new Error(`lane worktree ${wt} does not exist`); // no folder: git cannot run there at all
    const v = await io.confine.verify({ wt, cwd });
    if (v?.ok !== false) return;
    const e = v.evidence ?? {};
    confineRefusal = `Lane worktree ${wt} is not confined (${at}): ${v.why}; git toplevel ${e.toplevel ?? "(none)"}, git common dir ${e.common_dir ?? "(none)"}, repository common dir ${e.repo_common_dir ?? "(unknown)"}. Stopped before any git write (#5825).`;
    ev({ event: "WORKTREE_NOT_CONFINED", at, why: v.why, ...e });
    throw confineError();
  }
  const git = async (args, o = {}) => {
    if ((o.cwd ?? wt) === wt && GIT_WRITES.has(args[0])) await assertConfined(`git ${args[0]}`);
    return io.git(args, { cwd: wt, ...o, env: { ...laneGitEnv, ...o.env } });
  };
  let captureScope = null; // #7055: the routes the visual check renders for a head, and why {sha, source, routes, dropped, notes, note}
  let pageVisual = null; // #5770: the engine's visual capture {sha, screenshots, errors, rows}, kept for the page gate and the PR body

  const ctxStats = { restarts: 0, continues: 0, compactions: 0, turns: 0 }; // #5829: reported on the lane result
  const builderTriggers = []; // #4362: implement-attempt triggers in order, for the lane's first-pass flag
  let usageUnknown = false, inflight = null; // #5334: a killed session streamed nothing; the builder call in flight (flushed when a signal ends the run)
  const impl = { cost: 0, models: new Set() }; // #4397: implement spend and reported models, for the verifier
  // #4392: implement turn budget for the lane's size, and its turn tally; off unless given (the CLI passes readCoreLimits' defaults)
  const tb = makeTurnBudget(turnBudgets ?? { S: 0, M: 0, L: 0 });
  /** `trigger` (#4362): why the attempt ran, one of fixround.mjs TRIGGERS; `resume` (#4407): the session it resumed. */
  let planAttempts = 0;
  async function attempt(phase, n, r, mode = null, trigger = null, restartOf = null, resume = null) {
    const killed = r?.killed === true; // #5334: a session cut off before its result line: cost estimated from the streamed tokens, unknown when none streamed
    const est = killed && num(r?.costUsd) == null ? estimateCostUsd(r?.usage, r?.model) : null;
    const c = sessionCostDelta(sessionCosts, { resume, sessionId: r?.sessionId ?? null, cost: est ?? num(r?.costUsd), estimated: est != null, pending: stoppedCosts });
    if (killed && !r?.usage) usageUnknown = true;
    if (issueCap && !r?.capCounted) { issueCap.spend(c.delta); issueCap.save(); } // #7033: other sessions are counted in callRunner
    if (trigger === "plan") planAttempts++; // plan_sessions: planning attempts this run (one for a typical lane)
    const rec = { event: "PHASE_ATTEMPT_USAGE", phase, attempt: n, trigger, ...(restartOf ? { restart_of: restartOf } : {}), usage: r?.usage ?? null, duration_ms: num(r?.durationMs) ?? 0,
      cost_usd: est ?? num(r?.costUsd), cost_usd_delta: c.delta, ...(est != null ? { cost_estimated: true } : {}), ...(killed && !r?.usage ? { usage_unknown: true } : {}), cost_usd_session: c.session, model: r?.model ?? null, turns: num(r?.turns), ...(mode ? { mode } : {}),
      ...(num(r?.baselineTokens) != null ? { baseline_tokens: num(r.baselineTokens) } : {}), ...(r?.tools ? { tools: r.tools } : {}), lane_profile: r?.laneProfile ?? laneProfile.name, ...(r?.route ? { route: r.route } : {}), ...expTag }; // #4410, #4629
    if (phase === "implement") { ctxStats.turns += num(r?.turns) ?? 0; builderTriggers.push({ trigger, restart_of: restartOf }); impl.cost += c.delta ?? 0; if (r?.model && r.model !== "default") impl.models.add(r.model); tb.note(num(r?.turns), stage === "implement"); }
    ev(rec); await emit(rec);
    modelMs += rec.duration_ms; // #4451: model time next to the lane's wall time
    const ledgerNow = phaseLedger.current(); // #5649: model time of contract and fix calls lands in those phases
    phaseLedger.addModel(phase === "review" ? "review" : phase === "tester" ? "thin_tester" : ledgerNow === "contract" || ledgerNow === "fix" || ledgerNow === "thin_probe" ? ledgerNow : stage === "plan" ? "plan" : "implement", rec.duration_ms, c.delta);
    const u = r?.usage ?? {};
    usage.cost_usd += c.delta ?? 0;
    usage.input += u.input_tokens ?? 0; usage.output += u.output_tokens ?? 0;
    usage.cache += (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  }
  let flowLane = null; // #6724: the flow-ab lane state (flow.mode ab only)
  let iss; // the issue as read at intake; declared early so the comment helpers below can see it
  const localPosts = []; // #5979: comments this lane created, so a second post in the same run sees them
  const allComments = () => [...(iss?.comments ?? []), ...localPosts];
  let statusQ = Promise.resolve(); // #6245: status writes run one at a time, so a stage edit never overwrites a section a concurrent post just wrote
  let statusCache = null; // #5592: {id, sections} of this issue's one FORGE:STATUS comment, edited in place
  let postContractHash = null; // #5931: the frozen contract hash once known; in-place comments are keyed to it
  const post = async (marker, body, on = issue) => {
    if (on === issue && isStatusPost(marker)) { // machine-state markers: a section of the one status comment, not a comment of their own
      try {
        const r = await (statusQ = statusQ.catch(() => {}).then(() => writeStatus({ known: statusCache, comments: iss?.comments, trusted: isTrustedIssueComment, markers: Array.isArray(marker) ? marker : [marker], text: body, cap: capComment,
          create: async (b) => /https?:\/\/\S+/.exec(String(await ghw(["issue", "comment", String(on), "-R", repo, "--body", b])))?.[0] ?? null,
          patch: (id, b) => ghw(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${id}`, "-f", `body=${b}`]) })));
        statusCache = { id: r.id, sections: r.sections };
        return r.url;
      } catch (e) { if (e?.deferCode) throw e; /* a failed status edit falls back to a plain comment below */ }
    }
    if (on === issue && isUpsertPost(marker)) { // one comment edited in place across requeues (the marker still leads the body)
      return postUpsert({ gh: ghw, repo, issue: on, markers: marker, body, comments: iss?.comments, cap: capComment });
    }
    if (on === issue && isKeyedPost(marker) && !(postContractHash && IN_PLACE_MARKERS.includes(Array.isArray(marker) ? marker[0] : marker))) { // #5986: one comment per (kind, content hash) with a repeat counter; at 12 engine comments edit in place only
      return postKeyed({ gh: ghw, repo, issue: on, marker: Array.isArray(marker) ? marker[0] : marker, body, cap: capComment });
    }
    const marks = (Array.isArray(marker) ? marker : [marker]).map((m) => `<!-- ${m} -->`).join("\n");
    const first = Array.isArray(marker) ? marker[0] : marker;
    const keyed = on === issue && !!postContractHash && IN_PLACE_MARKERS.includes(first);
    const full = capComment(`${marks}\n${body}${keyed ? `\n${contractKey(postContractHash)}` : ""}`);
    if (on === issue && IN_PLACE_MARKERS.includes(first)) { // #5979: re-post only on a state change; FACTS and DEPENDENCY are edited in place; #5931: all of them per contract hash once frozen
      const d = decidePost({ marker: first, body: full, contractHash: keyed ? postContractHash : null, comments: allComments(), trusted: (c) => c?.__mine === true || isTrustedIssueComment(c) });
      if (d.action === "skip") return d.prior.url ?? null;
      const id = d.action === "patch" ? commentId(d.prior) : null;
      if (id) {
        try { await ghw(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${id}`, "-f", `body=${full}`]); d.prior.body = full; return d.prior.url ?? null; } catch { /* deleted or not ours: a new comment */ }
      }
    }
    const out = String(await ghw(["issue", "comment", String(on), "-R", repo, "--body", full])).trim();
    const url = /https?:\/\/\S+/.exec(out)?.[0] ?? null;
    if (on === issue) localPosts.push({ body: full, url, __mine: true });
    return url;
  };
  stageRep = createStageReporter({ now, write: (text) => post("FORGE:STAGE", text), emit: (e) => ev(e) }); // #6245
  /** Best effort; `true` when the transition succeeded (#4337: the decomposed close needs to know). */
  const label = async (state) => { try { await retrying(() => io.transitionLabel(issue, state), { transient: GH_TRANSIENT_RE, attempts: 4, sleep: sleepFn, random }); return true; } catch { /* labels are best effort */ return false; } };
  const postRun = makePostRun({ ev, sleep: sleepFn, now }); // #5437: bookkeeping after RUN_TERMINAL, idempotent and retried
  const usageLine = () => `cost $${usage.cost_usd.toFixed(4)}, tokens ${usage.input} in / ${usage.output} out / ${usage.cache} cache, wall ${Math.round((now() - t0) / 60000 * 10) / 10} min`;

  // ---- lease (same FORGE:STATE lease the full path uses) ----
  const myHost = o.hostName ?? osHostname();
  // #4920: unique per lane. A sandbox's pid is 1, so `core_<pid>` made every remote lane the same holder and the lease never refused one.
  const agentId = o.agentId ?? `core_${sanitizeLeaseHost(myHost)}_${o.pid ?? process.pid}_${randomBytes(3).toString("hex")}`;
  const leaseObj = () => ({ by: agentId, until: now() + leaseTtlMs, host: myHost, pid: o.pid ?? process.pid, ...(o.batchId ? { batch: o.batchId } : {}) }); // #5654: the batch id lets its own requeue tell this lease from a foreign one
  /** Provably dead: same host and `kill(pid, 0)` throws ESRCH. A different host keeps the TTL behaviour. */
  const holderDead = (l) => {
    const parsed = parseLeaseHolder(l?.by);
    const h = l?.host ?? parsed?.host, pid = l?.pid ?? parsed?.pid;
    if (!h || !Number.isSafeInteger(pid) || pid <= 0 || sanitizeLeaseHost(h) !== sanitizeLeaseHost(myHost)) return false;
    try { (o.killFn ?? process.kill.bind(process))(pid, 0); return false; } catch (e) { return e?.code === "ESRCH"; }
  };
  // #5991: a lease of a batch that no longer owns the issue (a sandbox holder is pid 1 on another host) is taken over at once
  const gone = (l) => holderDead(l) || holderGone(l, { liveBatches: typeof o.liveBatches === "function" ? (() => { try { const ids = o.liveBatches(issue); return Array.isArray(ids) ? [...ids, o.batchId] : null; } catch { return null; } })() : null });
  const leaseTtlMs = o.leaseTtlMs ?? 25 * 60000; // below the projector's 30 min honour cap
  let leaseState = null, leaseTimer = null;
  // #6400: suspend/parked come from the issue's current state, never the start-of-lane snapshot (a cleared marker must not resurrect); the first write reuses the admission read
  let leaseWrote = false;
  const markerOpts = () => ({ batchId: o.batchId, now: now(), ttlMs: o.suspendTtlMs });
  const writeLease = async (lease, extra = {}) => {
    let cur = leaseState;
    if (leaseWrote && io.projector.readState) { try { cur = (await io.projector.readState(issue)) ?? leaseState; } catch { /* unreadable: the snapshot */ } }
    leaseWrote = true;
    return io.projector.writeState(issue, { ...mergeLiveMarker(leaseState, cur, markerOpts()), ...extra, lease });
  };
  let leaseTaken = false, checkpointAt = null;
  /** #6575: the dispatcher asked for a WIP checkpoint (`checkpoint` on FORGE:STATE) before it stops this lane: commit and push once per request. */
  const checkpointOnRequest = async (st) => { const c = st?.checkpoint; if (!c || c.at === checkpointAt || (c.batch && o.batchId && c.batch !== o.batchId)) return; checkpointAt = c.at; try { await checkpoint(c.reason ?? "dispatcher stop"); } catch { /* best effort */ } };
  const renew = async () => { if (io.projector && leaseState && !finishing) { /* never re-take a lease a finish (or signal) released */ try { if (o.batchId && io.projector.readState) { const cur = await io.projector.readState(issue); const m = cur?.suspend; if (m && !(m.reason === "held" && cur?.lease?.by === agentId) /* #6996: a held lane keeps its lease until it stops at its next step */ && !keptMarkerSatisfied(m, markerOpts())) { await checkpointOnRequest(cur); return; } if (cur?.lease?.by === agentId) leaseTaken = true; if (cur && !cur.lease && leaseTaken) { if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; } return; } /* #6575: the dispatcher released this lease (it recorded the lane ended): never re-take it */ await checkpointOnRequest(cur); } /* #6008: the dispatcher's suspend marker stays; the lease is not renewed under it */ await writeLease(leaseObj()); } catch { /* best effort */ } } };
  async function releaseLease(reason, code = null, mergedTo = null) {
    if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; }
    if (!io.projector || !leaseState) return;
    const terminal = ["merged", "invalid", "needs-human", "engine-error"].includes(reason);
    // forge#4275: the typed outcome code and failure classes ride on FORGE:STATE, so the next run's context pack reads them typed.
    const typed = terminal ? { terminalCode: code ?? null, failureClasses: [...failureClasses].sort(), ...(reason === "merged" && mergedTo ? { mergedTo } : {}) } : {}; // #4711: where the change landed
    const pending = pendingRecord().length ? { pendingFollowups: pendingRecord() } : {}; // #5141: unfiled follow-ups, filed later by the marker
    try { await writeLease(null, terminal ? { terminal: true, terminalReason: reason, ...typed, ...pending } : pending); } catch { /* best effort */ }
  }

  // Pipeline trajectory (posted once at the end): phase rows, decisions, anomalies.
  let depResults = [], gateProvisioned = false, gatePyTried = new Set(); // #5447
  const T = { issue, validate: null, plan: null, implement: null, review: null, pr: null, merge: null, close: null, decisions: [], anomalies: [] };
  const failureClasses = new Set(); // forge#4275: conformance failure codes seen this run (gate failures, shadow would-fail)
  const ctxBase = parseContextPackConfig(o.contextPack ?? {});
  const ctxArm = contextArm({ mode: ctxBase.mode, repo, issue }); // #4444: ab picks a stable on|shadow arm per issue
  let ctxCfg = { ...ctxBase, mode: ctxArm.mode }; // #5340: re-resolved once the issue is read (milestone/parent default)
  let surfaceClaim = null; // #5340: the shared-surface slots held from contract freeze to teardown
  const claimSurfaceSlots = async (frozen) => { // every path that settles `frozen` (light, fresh, recovered) calls this once; idempotent
    const surfaces = parseSharedSurfaces(o.sharedSurfaces);
    if (!surfaces.length || !io.sequenceLease || surfaceClaim || !frozen) return;
    surfaceClaim = await claimSurfaces({ lease: io.sequenceLease, repo, issue, surfaces, paths: (frozen.deliverables ?? []).map((d) => d.path), maxWaitS: ciMaxMinutes * 60 }).catch(() => null);
    if (surfaceClaim?.names.length) T.decisions.push(surfaceClaim.timedOut ? `Shared surface slot ${surfaceClaim.names.join(", ")} timed out (fail-open)` : `Shared surface slot held: ${surfaceClaim.names.join(", ")} (waited ${Math.round(surfaceClaim.waitMs / 1000)}s)`);
  };
  const ctxAb = ctxArm.ab ? { context_ab: true } : {};
  if (ctxArm.ab) T.decisions.push(`Context pack A/B (#4444): arm ${ctxArm.mode}`);
  const exploreCfg = parseExploreConfig(o.explore ?? {}); // #4391
  if (exploreCfg.mode === "on") T.decisions.push(`Explorer subagent (on): model ${exploreCfg.model}`);
  const thinCfg = parseThinConfig({ ...(o.thin ?? {}), lane_mode: o.laneMode }, { reviewerModel, precheckTimeoutS: vcfg.precheckTimeoutSeconds }); // #6767: unset = "current"
  const laneMode = thinCfg.laneMode;
  let ctxLane = null; // forge#4275: rerun | child | first, set once the issue is read
  let pitMatched = null; // #4375: pitfalls in the pack that match the issue's files; null when no pack was compiled
  let factsSeen = []; // #4401: trusted comment bodies on the issue, so an identical FORGE:FACTS is never posted twice
  let guardAddedMs = 0; // #4705 (R12): wall time the guard gate added, summed over the lane, carried on RUN_TERMINAL
  let verifiedLane = null; // #5339: true when the lane merged with no transferred or unverified requirement (carried on RUN_TERMINAL)
  let shadowWould = null; // forge#4165: the shadow gate's verdict, carried on RUN_TERMINAL (no telemetry write of its own)
  const kinds = normalizeKindModes(conformanceKinds); // engine.conformance_kinds: a failure code's own mode
  let domains = [], domainsLogged = null; // #5099: review domains the diff touches (review-roster.sh path triggers)
  let reproQ = null; // #5446: repro_quality of the frozen repro_test, carried on RUN_TERMINAL
  let firstReview = null; // #5345: the first gate judgement and review.incomplete of the first reply, on RUN_TERMINAL
  let adequacy = null, adequacyIn = {}, adequacyTel = null; // #5449: the Test adequacy rows of the last gate and the facts they were computed from
  let riskEnforced = null, gateRan = false; // #4398: declared risk paths that made a shadow lane enforce (sticky); the gate ran
  let done = null, finishing = null, wtCreated = false, salvagedRef = null;
  let exiting = false; // #6996: teardown has started
  let thinTried = false, thinFallback = null, thinKept = null, thinRounds = null, thinStop = null, thinTesterUsd = 0, thinTesterMs = 0, thinDisputes = 0, thinGateResult = null; // #6769: disputes raised and the merge gate result; #6768: the thin lane (lean.lane_mode thin) ran a thin step; the rest is what RUN_TERMINAL and MERGE_LEDGER carry
  const thinFields = () => ({ issue_class: issueClass(iss?.labels), ...(thinTried ? { thin_fallback: thinFallback, thin_probes_kept: thinKept ?? 0, thin_rounds: thinRounds ?? 0, thin_stop: thinStop, tester_usd: Math.round(thinTesterUsd * 1e6) / 1e6, tester_ms: Math.round(thinTesterMs), thin_disputes: thinDisputes, thin_merge_gate: thinGateResult } : {}) });
  let light = false, modelMs = 0; // #4451: the light lane finished without an upgrade (the same structure/hotspot gates as the full lane, #4502); summed session time
  let lightVerdict = null, lightUpgrade = null; // #4453: the eligibility verdict and the upgrade reason codes, on the run result for the bench
  let recoverUnlabelled = false; // #4297: the recovery lane removed needs-human; a final ci-pending (or needsHuman()) puts it back
  const runId = `${issue}-${t0}`;
  let runTmp = null, sandboxEnv = {}, sandboxDown = null; // #5450: test sandboxes of this lane (testsandbox.mjs)
  /** #5557: after the plan call, derive the classification record from Affected Files + the base-ref unit map, post FORGE:CLASSIFY and namespaced labels. Fail-open; a no-op without `.forge/release.yaml`. */
  async function classifyStage(correct) {
    try {
      const { parsePolicy, validatePolicy, POLICY_PATH } = await import("./release-config.mjs");
      const C = await import("./release-classify.mjs");
      let text; try { text = String(await git(["show", `${base}:${POLICY_PATH}`])); } catch { return; }
      const { policy } = parsePolicy(text);
      if (!policy || validatePolicy(policy).length) return;
      const md = await io.fs.read(`${wt}/${INVESTIGATION_FILE}`).catch(() => "");
      const { affectedFilesOf } = await import("./fastforward.mjs");
      const files = affectedFilesOf(md);
      const texts = {};
      for (const f of files.filter((x) => /migrations\//.test(x))) texts[f] = String(await io.fs.read(`${wt}/${f}`).catch(() => ""));
      const facts = C.deriveFacts(policy, files, { texts });
      let llm = null; try { llm = JSON.parse(await io.fs.read(`${wt}/${C.CLASSIFICATION_FILE}`)); } catch { /* text-only below */ }
      let problems = llm ? C.validateClassification(llm) : ["classification.json missing or unreadable"];
      if (problems.length && correct) { // one correction, as for the contract; a second failure falls back to text-only
        await correct(problems);
        try { llm = JSON.parse(await io.fs.read(`${wt}/${C.CLASSIFICATION_FILE}`)); problems = C.validateClassification(llm); } catch { llm = null; problems = ["classification.json missing or unreadable"]; }
      }
      if (problems.length) { ev({ event: "CLASSIFY_INVALID", problems }); llm = { type: "chore", severity: "P3", exists_in: "unknown", confidence: 0.3 }; }
      const live = policy.branches?.release;
      let liveSha = null; if (live) liveSha = String(await git(["rev-parse", `origin/${live}`]).catch(() => "")).trim() || null;
      let rec = C.buildClassifyRecord(llm, policy, facts, { text: problems.length > 0 });
      const run = async (command, sha) => { // repro on a detached checkout of the live sha under the run TMPDIR (#5557)
        const dir = `${runTmp ?? process.env.TMPDIR ?? "/tmp"}/classify-live-${issue}`;
        await git(["worktree", "add", "--detach", dir, sha]);
        try { const x = await io.runCommand({ command, cwd: dir, timeoutMs: 120000, env: laneEnv() }); const r = x?.r ?? x; const c = r?.rc ?? r?.exit; return typeof c === "number" ? c : 1; /* runCommand reports rc */ }
        finally { await git(["worktree", "remove", "--force", dir]).catch(() => {}); }
      };
      rec = await C.verifyExistsIn(rec, { git: (a) => git(a), liveSha, run: io.runCommand ? run : undefined });
      if (rec.exists_in === "unknown" && rec.lane_hint === "none") rec.lane_hint = "release";
      await io.fs.write?.(`${wt}/${C.CLASSIFICATION_FILE}`, JSON.stringify(rec, null, 1));
      await post("FORGE:CLASSIFY", C.renderClassify(rec));
      for (const l of C.labelsOf(rec)) { try { await ghc(["issue", "edit", String(issue), "-R", repo, "--add-label", l]); } catch { /* label may not exist */ } }
    } catch (e) { ev({ event: "CLASSIFY_FAILED", error: String(e?.message ?? e).slice(0, 200) }); }
  }
  let sparse = null; // #4221: {excluded, maxKb} when the lane worktree is a sparse checkout; null leaves prompts unchanged
  // #4395: lane profile. full (FORGEDOCK_FULL_SESSION=1): unchanged sessions; memory-off: no auto-memory; lane: also no CLAUDE.md, the lane file appended
  let laneApiResumes = 0; // #6105: builder sessions resumed after a transient API termination (RUN_TERMINAL api_resumes)
  let laneProfile = { name: process.env.FORGEDOCK_FULL_SESSION === "1" ? "full" : "memory-off", text: null };
  let toolchain = null; // #4163: {env, summary} when the repo pins its toolchain (env only with a pm shim); null leaves runner env and prompts unchanged
  // #4169: heavy steps take a host semaphore slot (io.heavy); LLM phases are not gated. `heavyEnv` puts the heavy shims on
  // the runner PATH; `waits` ({phase: ms}) and `heavyQueueMax` ride on the lane result for the batch report.
  const heavyCfg = o.heavy ?? {}, heavyOn = Boolean(io.heavy) && heavyCfg.enabled !== false;
  let heavyEnv = null, heavyWaitsFile = null, heavyQueueMax = 0, stage = "plan";
  let seqBuildNote = ""; // #5235: numbers reserved for this lane at build start (prompt paragraph)
  const recCfg = parseRecurrenceConfig(o.recurrenceConfig); // #5751: forge.yaml recurrence: (absent: mode on, threshold 2, no hot areas or counters)
  let hotLock = null; // #5751: the hot-area locks held until teardown
  let seqLease = null; // #4386: the host sequence lease, held from the merge-gate renumber through the merge
  const waits = {};
  const followupsFiled = []; // #5078: {issue, class, count} per tracking issue this lane filed into, for the batch report
  const pendingFollowups = []; // #5141: {req, why} whose filing kept failing in-lane; filed after the merge, else recorded
  const pendingRecord = () => pendingFollowups.filter((p) => !p.req.tracked).map((p) => ({ id: p.req.id, quote: String(p.req.quote ?? ""), disposition: p.req.disposition, why: p.why, marker: `FORGE:DEFERRED_FROM: #${issue}` }));
  let precheckMs = 0, precheckPlanMs = 0, precheckDeferred = 0, precheckRan = false; // #4331: pre-PR check wall time and deferrals, for the batch report
  const addWait = (phase, ms, queued = 0, cause = "heavy_queue") => {
    if (Number.isFinite(ms) && ms > 0) { waits[phase] = (waits[phase] ?? 0) + ms; phaseLedger.addWait(phase, cause, ms); } // #5349: by cause into the phase ledger
    if (Number.isInteger(queued)) heavyQueueMax = Math.max(heavyQueueMax, queued);
  };
  const lanePriority = () => priorityFromLabels(iss?.labels);
  /** A host heavy-step slot for an engine-side step, or null (no io.heavy, disabled, or the registry failed: ungated). */
  async function heavyAcquire(phase) {
    if (!heavyOn) return null;
    try { const g = await io.heavy.acquire({ issue, phase, priority: lanePriority() }, heavyCfg); addWait(phase, g?.waitMs, g?.queued); return g; } catch (e) { if (e?.code === "DISK_LOW") throw e; return null; } // #5421: a low disk refuses the step, any other failure is fail-open
  }
  async function heavyStep(phase, fn) { const g = await heavyAcquire(phase); try { return await fn(); } finally { try { g?.release?.(); } catch { /* fail-open */ } } }
  // ---- lane resource ledger (#4179): every owned resource is registered before it is created, released after its teardown ----
  let precheckSum = null, preflightEvents = []; // precheckSum {precheck_preflight_ran, precheck_preflight_clean}: the builder's own `forgedock check precheck` runs
  let preflightSum = null; // {preflight_ran, preflight_clean}: the builder's own `forgedock conformance check` runs, read at hand-off
  let ledger = null, deleteLocalBranch = false, laneHead = null; // #4958: laneHead = {branch, sha, pushedTo}
  let deletionRefusal = null; // #5819: evidence of a checkpoint that refused tracked-file deletions; the lane ends engine-error, nothing pushed
  const ledgerDo = (fn) => { if (!ledger) return; try { fn(ledger); } catch (e) { ev({ event: "LEDGER_ERROR", error: String(e?.message ?? e).slice(0, 300) }); } };
  const protectedBranch = (b) => isProtectedLaneBranch(b, { issue, lane, branches, defaults });
  /** Teardown from the ledger (#4179), on every exit path: builder pids, checkpoint of unpushed work, run tmp, worktree, branch, docker. */
  async function teardown(reason, extra) {
    exiting = true;
    const builderPids = (ledger ? ledger.entries("pid") : []).map((p) => Number(p.value));
    for (const p of ledger ? ledger.entries("pid") : []) {
      try { if (await io.killGroup?.(p.value, p.marker)) ledgerDo((l) => l.release("pid", p.value)); } catch { /* keep it listed */ }
    }
    // #5333: the worktree goes only after the builder processes exited (SIGTERM, then SIGKILL after a grace period).
    const stillRunning = io.proc?.alive && builderPids.length ? await waitPidsExit(builderPids, { alive: io.proc.alive, kill: io.proc.kill, sleep }).catch(() => []) : [];
    // Never discard work silently: an unmerged lane commits and pushes what is left before its worktree goes.
    const saved = !wtCreated || reason === "merged" || reason === "planned" || (await checkpoint(`exit (${reason})`)); // #5831: a plan lane built nothing: no checkpoint commit or push
    await reportLaneHead(reason);
    try { ghCache?.dispose?.(); } catch { /* best effort */ }
    if (runTmp) {
      try { if ((await io.runTmp.remove(runTmp)) !== false) ledgerDo((l) => l.release("tmp", runTmp)); } catch { /* best effort */ }
      runTmp = null;
    } // every terminal, including engine-error and deferred
    if (wtCreated && saved && !stillRunning.length) {
      let removed = false;
      try { await io.git(["worktree", "remove", "--force", wt], { cwd }); removed = true; } catch { /* best effort */ }
      try { await io.git(["worktree", "prune"], { cwd }); } catch { /* best effort */ }
      if (removed) ledgerDo((l) => l.release("worktree", wt));
      let branchDone = true;
      if ((reason === "invalid" && !extra.pr) || (reason === "merged" && deleteLocalBranch)) {
        try { await io.git(["branch", "-D", branch], { cwd }); } catch { branchDone = reason !== "merged"; }
      }
      if (branchDone) ledgerDo((l) => l.release("branch", branch));
    } else if (wtCreated) {
      ev({ event: "TEARDOWN_KEPT", reason: stillRunning.length ? `builder process ${stillRunning.join(",")} still running: worktree and branch kept` : "checkpoint failed: worktree and branch kept so no work is lost", worktree: wt });
    }
    if (sandboxDown) { try { await sandboxDown(); } catch { /* the ledger loop below retries */ } sandboxDown = null; }
    for (const kind of ["container", "volume"]) {
      for (const r of ledger ? ledger.entries(kind) : []) {
        if (!io.docker) continue;
        try { await io.docker(kind === "container" ? ["rm", "-f", String(r.value)] : ["volume", "rm", String(r.value)]); ledgerDo((l) => l.release(kind, r.value)); } catch { /* docker absent or busy: keep it listed */ }
      }
    }
    ledgerDo((l) => { if (l.remove()) ev({ event: "LEDGER_CLEARED", path: l.path }); else ev({ event: "LEDGER_KEPT", path: l.path, resources: l.entries().map((r) => `${r.kind}:${r.value}`) }); });
  }
  /**
   * #4162: save the worktree's uncommitted work (tracked, untracked and .forge-lean/) to refs/forge/salvage/<issue>/<ms>
   * before an earlier run's worktree is removed at the start of this run (a run that died hard never ran its
   * teardown checkpoint, #4179). It stages into the worktree's own index, which is discarded with the worktree, and
   * the ref lives in the shared repo, so it survives the removal. Returns the ref, or null when there is nothing to save.
   */
  async function salvage(why) {
    if (!io.fs?.exists || !(await io.fs.exists(wt))) return null;
    const g = (a) => io.git(a, { cwd: wt, env: laneGitEnv }); // #5825: a folder without its .git link fails here, never stages the checkout around it
    try {
      await g(["add", "-A"]);
      if (await io.fs.exists(join(wt, LEAN_DIR))) await g(["add", "-f", "--", LEAN_DIR]);
      const tree = String(await g(["write-tree"])).trim();
      const headTree = String(await g(["rev-parse", "HEAD^{tree}"])).trim();
      if (!/^[0-9a-f]{40,64}$/.test(tree) || tree === headTree) return null;
      const commit = String(await g(["-c", "user.name=forgedock", "-c", "user.email=forgedock@localhost", "commit-tree", tree, "-p", "HEAD", "-m", `forge salvage #${issue}: ${why}`])).trim();
      if (!/^[0-9a-f]{40,64}$/.test(commit)) return null;
      const ref = `refs/forge/salvage/${issue}/${now()}`;
      await io.git(["update-ref", ref, commit], { cwd });
      ev({ event: "WORKTREE_SALVAGED", ref, why });
      T.anomalies.push(`Uncommitted work from ${why} saved to \`${ref}\` (inspect: \`git diff HEAD ${ref} --stat\`)`);
      return ref;
    } catch (e) {
      ev({ event: "WORKTREE_SALVAGE_FAILED", why, error: String(e?.message ?? e).slice(0, 300) });
      return null;
    }
  }
  /**
   * #5825: move a lane folder that is not a registered worktree of this repo aside (`<root>/.quarantine/`), kept for
   * inspection and never reused. A folder that cannot be moved stops the lane engine-error before any git write.
   */
  async function quarantine(why, evidence = {}) {
    let to = null;
    try { to = await io.confine?.quarantine?.({ wt }); } catch (e) {
      ev({ event: "WORKTREE_QUARANTINE_FAILED", path: wt, why, error: String(e?.message ?? e).slice(0, 200), ...evidence });
      throw Object.assign(new Error(`Lane folder ${wt} is not a registered worktree (${why}) and could not be moved aside: ${String(e?.message ?? e).slice(0, 200)}. Stopped before any git write (#5825); remove the folder and rerun.`), { engineCode: OUTCOME_CODES.ENGINE_ERROR });
    }
    if (!to) throw Object.assign(new Error(`Lane folder ${wt} is not a registered worktree (${why}); no quarantine is available. Stopped before any git write (#5825).`), { engineCode: OUTCOME_CODES.ENGINE_ERROR });
    ev({ event: "WORKTREE_QUARANTINED", path: wt, to, why, ...evidence });
    T.anomalies.push(`Lane folder ${wt} was not a registered worktree (${why}); moved to \`${to}\` and a fresh worktree was added (#5825)`);
    return to;
  }
  /** #4162: stop processes still running inside the worktree (an orphaned runner from a dead run) before it is removed. */
  async function stopWorktreeProcs() {
    if (!io.proc) return;
    const procs = await Promise.resolve(io.proc.inDir(wt)).catch(() => []);
    if (!procs.length) return;
    for (const p of procs) io.proc.kill(p.pid, "SIGTERM");
    for (let i = 0; i < 10 && procs.some((p) => io.proc.alive(p.pid)); i++) await sleep(500);
    const left = procs.filter((p) => io.proc.alive(p.pid));
    for (const p of left) io.proc.kill(p.pid, "SIGKILL");
    ev({ event: "WORKTREE_PROCS_STOPPED", pids: procs.map((p) => p.pid), killed: left.map((p) => p.pid) });
    T.anomalies.push(`Stopped ${procs.length} process(es) still running in the worktree from an earlier run: ${procs.map((p) => `${p.pid} ${p.cmd ?? ""}`.trim().slice(0, 80)).join("; ")}`);
  }
  function finish(...args) {
    if (done) return Promise.resolve(done);
    if (laneRotations || laneLimited.size) args[2] = { ...(args[2] ?? {}), ...rotationFacts() }; // #5205: rotations + limited accounts ride on the lane result
    finishing ??= finishOnce(...args); // a signal during a normal finish waits for the same teardown
    return finishing;
  }
  async function finishOnce(reason, detail = "", extra = {}, codeOverride = null) {
    stageRep?.close(); // #6245
    await flushInflight(); // #5334: a signal mid-attempt: the session's usage so far is recorded before RUN_TERMINAL
    if (issueCap) { await issueCap.finish(); ev({ event: "ISSUE_BUDGET", ...issueCap.record() }); } // #7033
    try { io.host?.recordPeakRss?.(Math.ceil(process.resourceUsage().maxRSS / 1024)); } catch { /* fail-open (#5845): the learned lane footprint is best effort */ }
    try { seqLease?.release(); } catch { /* fail-open */ }
    seqLease = null;
    try { surfaceClaim?.release(); } catch { /* fail-open */ }
    surfaceClaim = null;
    try { hotLock?.release(); } catch { /* fail-open */ }
    hotLock = null;
    try { await io.sequenceLease?.undeclare?.({ repo, issue }); } catch { /* fail-open (#5340) */ }
    try { await io.sequenceLease?.unreserve?.({ repo, lane, issue }); } catch { /* fail-open (#4526) */ }
    if (heavyWaitsFile) { // #4169: builder-run heavy waits, read before teardown removes the run TMPDIR
      try { const sw = sumWaits(await io.fs.read(heavyWaitsFile)); heavyQueueMax = Math.max(heavyQueueMax, sw.queueMax); for (const [ph, ms] of Object.entries(sw.waits)) addWait(ph, ms); } catch { /* no heavy step ran */ }
    }
    if (setupWait) await setupWait.catch(() => {}); // #5434: never remove the worktree under a running install
    const deferTail = reason === "merged"; // #5437: a merged lane's facts, trajectory and teardown run after RUN_TERMINAL (postRun)
    if (!deferTail) {
      await postLaneFacts(); // #4401: before teardown removes the worktree's result.json
      await teardown(reason, extra); // first: unpushed work is pushed while this run still holds the lease
      if (confineRefusal && !String(detail).includes(confineRefusal)) { // #5825: an unconfined lane folder ends the lane engine-error, with the evidence
        if (reason !== "engine-error") ev({ event: "TERMINAL_OVERRIDDEN", from: reason, to: "engine-error", why: "lane folder is not a confined worktree" });
        detail = `${confineRefusal}${detail ? ` (lane was ending ${reason}: ${String(detail).split("\n")[0].slice(0, 200)})` : ""}`;
        reason = "engine-error"; codeOverride = OUTCOME_CODES.ENGINE_ERROR;
      }
      if (deletionRefusal && !String(detail).includes(deletionRefusal)) { // #5819: a refused checkpoint ends the lane engine-error, with the evidence
        if (reason !== "engine-error") ev({ event: "TERMINAL_OVERRIDDEN", from: reason, to: "engine-error", why: "checkpoint refused tracked-file deletions" });
        detail = `${deletionRefusal}${detail ? ` (lane was ending ${reason}: ${String(detail).split("\n")[0].slice(0, 200)})` : ` (lane was ending ${reason})`}`;
        reason = "engine-error"; codeOverride = OUTCOME_CODES.ENGINE_ERROR;
      }
    }
    const code = codeOverride ?? codeForTerminalReason(reason);
    // forge#4165: pr, milestone and the conformance verdict ride on the existing RUN_TERMINAL write (verdict-mix queries).
    const term = { event: "RUN_TERMINAL", reason, code, ...(extra.cliResult != null ? { cli_result: extra.cliResult } : {}), ...(typeof extra.cliIsError === "boolean" ? { cli_is_error: extra.cliIsError } : {}), ...(extra.account ? { account: extra.account } : {}), // #5762
      ...(extra.pr ? { pr: extra.pr } : {}), ...(milestone ? { milestone } : {}), ...(verifiedLane != null ? { verified: verifiedLane } : {}),
      ...(reproQ ? { repro_quality: reproQ } : {}), conformance_mode: conformance === "enforce" || riskEnforced ? "enforce" : "shadow", ...(shadowWould ? { shadow_would: shadowWould } : {}), ...(firstReview ? { first_review: firstReview } : {}), ...(adequacyTel ?? {}), ...(preflightSum ? { preflight_ran: preflightSum.preflight_ran, preflight_clean: preflightSum.preflight_clean } : {}), ...(precheckSum ? { precheck_preflight_ran: precheckSum.precheck_preflight_ran, precheck_preflight_clean: precheckSum.precheck_preflight_clean } : {}),
      ...(laneHead && reason !== "merged" ? { lane_branch: laneHead.pushedTo ?? "unpushed", lane_sha: laneHead.sha } : {}), context_pack: ctxCfg.mode, ...ctxAb, ...expTag, lane_mode: thinTried ? "thin" : "current", ...thinFields(), // #6767, #6768: "thin" when a thin step ran (a fallback is thin_fallback)
       explore: exploreCfg.mode, wall_ms: now() - t0, ...(guardAddedMs ? { guard_added_ms: guardAddedMs } : {}), model_ms: modelMs, ...(usageUnknown ? { usage_unknown: true } : {}), light, ...(ctxLane ? { lane_type: ctxLane } : {}), ...(pitMatched != null ? { pitfalls_matched: pitMatched } : {}), ...(laneApiResumes ? { api_resumes: laneApiResumes } : {}), builder_sessions: sessionCosts.size, plan_sessions: planAttempts, split_plan: splitPlan === true, // #6207
      ...(tb.record() ? { turns: tb.record() } : {}),
      ...(routingCfg.tier !== "auto" ? { builder_tier_setting: routingCfg.tier } : {}), ...(route ? { builder_tier: route.tier, builder_class: route.class, builder_escalated: escalated, builder_model: route.model ?? "default", ...(route.arm ? { builder_arm: route.arm } : {}), ...(ctxKind ? { builder_kind: ctxKind } : {}) } : {}), ...terminalFields(decisionLog) }; // forge#4275: the on/off A/B groups runs by these; #4394: per-tier stats
    Object.assign(term, overheadStats(null, term.wall_ms, term.model_ms)); // fixed_overhead_ms + model_share for the SLO
    const phases = phaseLedger.snapshot(); // #4908: run log gets the nested ledger, FORGE:TELEMETRY the flattened scalars
    const ghCalls = ghCallsEvent({ meter: ghMeter, budget: io.ghBudget, since: ghBudgetAtStart });
    ev(ghCalls);
    Object.assign(term, { gh_calls: ghCalls.requested.total, gh_graphql: ghCalls.requested.graphql, gh_rest: ghCalls.requested.rest });
    if (flowLane) { try { ev(flowLane.terminal(reason, { ...(firstPassOf(builderTriggers) != null ? { first_pass: firstPassOf(builderTriggers) } : {}), rounds: builderTriggers.length, usd: usage.cost_usd, wall_ms: term.wall_ms })); } catch { /* #6724: logging never blocks the end */ } }
    ev({ ...term, phases });
    await emit({ ...term, ...flattenPhases(phases) });
    try { writeDigest({ issue, repo, reason, code, detail, T, usage, wallMs: term.wall_ms ?? null, placement: process.env.FORGE_PLACEMENT ?? null, files: String(await git(["diff", "--name-only", `${base}...HEAD`]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean) }); } catch { /* #6338: the digest is best effort */ }
    if (reason === "merged") { // #6203: one MERGE_LEDGER record per merge (first_pass, human touches, test delta, CI attempts, deduped cost, wall per phase)
      try {
        await emit(buildMergeLedger({ firstPass: firstPassOf(builderTriggers), zeroRework: zeroReworkOf(builderTriggers), recovered: Boolean(recover), attempt: recover?.attempt ?? o.attempt ?? 1, ciVerifies: ciVerifies + ciMergeFixRounds, ciFixRounds: builderTriggers.filter((x) => x.trigger === "ci_red" || x.trigger === "merge_ci").length,
          files: String(await git(["diff", "--name-only", `${base}...HEAD`]).catch(() => "")).split("\n"), comments: allComments(), sinceMs: Date.now() - (now() - t0), costUsd: usage.cost_usd, phases, wallMs: now() - t0, engineVersion: ENGINE_VERSION, tier: route?.tier, arm: route?.arm, model: route?.model, decisions: decisionLog, builderSessions: sessionCosts.size, planSessions: planAttempts, splitPlan: splitPlan === true, pr: extra.pr, preflightRan: preflightSum?.preflight_ran, preflightClean: preflightSum?.preflight_clean, precheckPreflightRan: precheckSum?.precheck_preflight_ran, precheckPreflightClean: precheckSum?.precheck_preflight_clean, extra: thinFields() }));
      } catch { /* the ledger is best effort */ }
    }
    // #4297: only a final failure the runner never requeues puts needs-human back (needsHuman() relabels on its own path). invalid,
    // decomposed and dependency-* are legitimate non-failure endings; deferred/engine-error may be requeued, so the batch runner
    // (orchestrate settle, relabelNeedsHuman) relabels those once they are final. #4302: a non-final attempt never relabels; the runner
    // either launches the next attempt or relabels in settle.
    if (recoverUnlabelled && recover.final && (reason === "ci-pending" || reason === "budget-exceeded")) { // #4505: budget-exceeded too
      try {
        await post("FORGE:NEEDS_HUMAN", `## Needs human\n${laneRecoveryEvidence(reason, code, detail)}\n\nsig=${repeatSignature(code, detail)}\n\n_${usageLine()}_`);
        await ghc(["issue", "edit", String(issue), "-R", repo, ...labelEditArgs("needs-human")]);
      } catch { /* best effort */ }
    }
    if (reason === "needs-human" || reason === "engine-error" || (recoverUnlabelled && recover.final && (reason === "ci-pending" || reason === "budget-exceeded"))) { // #6076: one version-stamped FORGE:LANE_AUDIT at the unhappy terminals; never changes how the lane ends
      try {
        let gapCfg; try { gapCfg = parseGapConfig(parseForgeYaml(readFileSync(join(o.cwd ?? wt, "forge.yaml"), "utf8"))); } catch { gapCfg = parseGapConfig({}); }
        await runLaneAudit({ gap: makeGapAuditor({ gh: ghc, cfg: gapCfg, repo }), issue, reason, code, detail, comments: allComments(), trusted: (c) => c?.__mine === true || isTrustedIssueComment(c), phases: phaseLedger.snapshot(), post: (m, b) => post(m, b), llm: (ev) => classifyWithLlm(ev, { runner: io.runner, cwd: o.cwd ?? wt }),
          stamp: buildStamp({ engineVersion: ENGINE_VERSION, forgeYamlHash: forgeYamlHash(o.cwd ?? wt), batchId: o.batchId ?? null, attempt: recover?.attempt ?? o.attempt ?? 1 }) });
      } catch { /* the audit is best effort */ }
    }
    if (["needs-human", "engine-error", "dependency-open", "dependency-blocked", "dependency-unreadable", "decomposed", "host-task"].includes(reason)) {
      const wf = ["investigating", "building", "in-review"].map((x) => `workflow:${x}`).join(",");
      try { await ghc(["issue", "edit", String(issue), "-R", repo, "--remove-label", wf]); } catch { /* best effort */ }
    }
    if (recover) { try { await ghc(["issue", "edit", String(issue), "-R", repo, "--remove-label", "workflow:recovering"]); } catch { /* best effort (#5647): the batch re-marks a requeued attempt */ } }
    if (["merged", "invalid", "needs-human", "budget-exceeded"].includes(reason)) {
      if (reason === "budget-exceeded") T.close = ["left open", "recoverable budget.exceeded"]; // #4505: not a human escalation
      else if (reason === "merged") T.close = [extra.awaitingRelease ? `left open (merged into ${extra.awaitingRelease}; closes once live and verified)` : extra.keptOpen ? "left open (follow-up pending)" : extra.close === "partial" ? "issue closed (partial)" : "issue closed (completed)", "label workflow:merged"]; // #5159
      else if (reason === "invalid" && extra.close === "already-fixed") T.close = ["issue closed (completed)", "already fixed on the base"]; // #5080
      else if (reason === "invalid") T.close = ["issue closed (not planned)", "label workflow:invalid"];
      else { T.close = ["left open", "label needs-human"]; T.anomalies.push(`needs-human: ${String(detail).split("\n")[0].slice(0, 300)}`); }
      const postTrajectory = async () => { try { await post(["FORGE:TRAJECTORY", REGISTER_MARKER], renderTrajectory({ ...T, usage: usageLine() })); } catch { /* best effort */ } };
      if (deferTail) { postRun.add("lane-facts", postLaneFacts); postRun.add("trajectory", postTrajectory); } else await postTrajectory();
    }
    if (deferTail) postRun.add("teardown", () => teardown(reason, extra)); // last: the structure delta and guard read the worktree
    if (reason === "merged" || reason === "invalid") await clearPipelineLabels({ gh: ghc, repo, issue, onFail: (n, e) => T.anomalies.push(`pipeline labels not cleared${n.length ? `: ${n.join(", ")}` : ""} (${String(e?.message ?? e).slice(0, 120)})`) }); // #5592/#5759: a merged or closed issue keeps no needs-human / parked:* / remediation-queue
    await releaseLease(reason, code, extra.mergedTo ?? null);
    done = { terminalReason: reason, detail, branch, worktree: wt, engineVersion: ENGINE_VERSION, ...(issueCap ? { issueBudget: issueCap.record() } : {}), ...(postContractHash ? { contractHash: postContractHash } : {}), ...(cascadeLog.kinds.length ? { cascade: cascadeLog.kinds[cascadeLog.kinds.length - 1], cascades: [...cascadeLog.kinds], cascade_cost_usd: Math.round(cascadeLog.costUsd * 1e6) / 1e6, cascade_minutes: Math.round(cascadeLog.ms / 6000) / 10 } : {}), cost_usd: usage.cost_usd, tokens: { input: usage.input, output: usage.output, cache: usage.cache }, wall_ms: now() - t0, model_ms: modelMs, phases: phaseLedger.snapshot(),
      ...(laneHead && reason !== "merged" ? { laneHead: { ...laneHead } } : {}), light, ...(lightVerdict ? { light_eligibility: lightVerdict } : {}), ...(lightUpgrade ? { light_upgrade: lightUpgrade } : {}), // #4453
      ...(Object.keys(waits).length ? { waits: { ...waits } } : {}), ...(followupsFiled.length ? { followups: followupsFiled.map((f) => ({ ...f })) } : {}), ...(pendingRecord().length ? { pendingFollowups: pendingRecord() } : {}), ...(heavyQueueMax ? { heavyQueueMax } : {}), ...(precheckRan ? { precheckMs, precheckPlanMs, precheckDeferred } : {}),
      ...(firstPassOf(builderTriggers) != null ? { firstPass: firstPassOf(builderTriggers) } : {}), ...(tb.record() ? { turns: tb.record() } : {}), context: { ...ctxStats, cost_usd: impl.cost }, // #4392, #5829
      ...(route ? { builderRoute: { tier: route.tier, class: route.class, escalated, model: route.model ?? "default", ...(route.arm ? { arm: route.arm } : {}) } } : {}),
      ...(gateRan ? { conformance: { mode: conformance === "enforce" || riskEnforced ? "enforce" : "shadow", would: shadowWould, ...(adequacyCounts(adequacy) ? { test_adequacy: adequacyCounts(adequacy) } : {}), risk: Boolean(riskEnforced), ...(Object.keys(kinds).length ? { kinds: [...failureClasses] } : {}) } } : {}), ...extra };
    if (extra.planned) done.planned = extra.planned; // #5831
    if (deferTail && o.deferPostRun) done.postRun = () => postRun.run(); // the caller runs it once the lane slot is free
    else await postRun.run();
    return done;
  }
  /** #4401: post the lane's FORGE:FACTS (result.json facts and validation, changed files, contract decisions); never fails a run. */
  async function postLaneFacts() {
    if (!base) return;
    try {
      const result = await readResult();
      const rec = result ? normaliseFacts(result, { files: await stageFiles(), contract: await readContract(), head: String(await git(["rev-parse", "HEAD"]).catch(() => "")).trim() }) : null;
      if (!rec) return;
      const body = renderFactsRecord(rec);
      if (factsSeen.some((b) => String(b ?? "").includes(body))) return;
      await post(FACTS_MARKER, body);
      T.decisions.push(`FORGE:FACTS: ${rec.rejected.length} rejected approach(es), ${rec.hotspots.length} hot spot(s) on ${rec.files.length} file(s)`);
    } catch { /* best effort */ }
  }
  /** #4297/#4316: a recovery lane that ended unmerged keeps needs-human with this evidence (shared text in render.mjs). */
  const laneRecoveryEvidence = (reason, code, detail) => recoveryEvidence({ code: recover.code, attempt: recover.attempt, outcome: reason, resultCode: code, detail });
  let closedDeps = []; // #4725: `Depends on` edges the live check found closed: satisfied, flagged in the needs-human comment
  /** #4730: an issue whose only content is an ask already registered on #existing is closed as a duplicate, linked; any extra content keeps it open. */
  async function duplicateAskIssue(existing, asks) {
    try {
      const v = JSON.parse(String(await ghc(["issue", "view", String(issue), "-R", repo, "--json", "title,body"])));
      if (!asks.some((a) => a && onlyAsk(v.title, v.body, a))) return false;
      await ghw(["issue", "close", String(issue), "-R", repo, "--reason", "not planned", "--comment", `Duplicate owner ask: its only content is the ask already recorded on #${existing}. Answering #${existing} covers this issue.`]);
      await label("invalid");
      T.decisions.push(`Closed as a duplicate of the owner ask on #${existing}`);
      return true;
    } catch { return false; }
  }
  const labelFailed = (step, e) => { // #4905: a failed needs-human comment/label call is recorded, not swallowed (the issue showed needs-human with no label)
    const error = String(e?.message ?? e).slice(0, 200);
    T.anomalies.push(`needs-human ${step} failed: ${error}`); ev({ event: "NEEDS_HUMAN_LABEL_FAILED", step, error });
  };
  /** #6206: ` base=<12> in=<16> code=<code>` appended to a park's sig line: the fingerprint stop admits again only when the base head or the input changed. Never throws. */
  async function admitStamp(code) {
    if (!stampable(code)) return "";
    try {
      const sha = String(await git(["rev-parse", base])).trim();
      const s = renderStamp({ base: sha, input: inputOf({ iss, comments: allComments(), trusted: (c) => c?.__mine === true || isTrustedIssueComment(c), engineVersion: ENGINE_VERSION }), code });
      return s ? ` ${s}` : "";
    } catch { return ""; }
  }
  async function needsHuman(why, code = OUTCOME_CODES.ENGINE_ERROR, { ask: askText, note: askNote = "", ...extra } = {}) {
    if (issueCap && isCapCode(code)) { // #7033: one comment and the label, on any lane (a recovery too); finish() pushes the work
      if (issueCap.stop(code)) { try { await postKeyed({ gh: ghw, repo, issue, marker: "FORGE:NEEDS_HUMAN", body: `## Needs human\n${why}\n\n_${usageLine()}_`, cap: capComment, limit: Infinity }); } catch (e) { labelFailed("comment", e); } }
      issueCap.save();
      try { await ghc(["issue", "edit", String(issue), "-R", repo, ...labelEditArgs("needs-human")]); } catch (e) { labelFailed("label", e); }
      return finish("needs-human", why, { code, ...extra, ...(recover ? { recovery: true } : {}) }, code);
    }
    // #4725: a recorded premise (`Premise: <kind>:<arg>`) that already holds is no blocker: no label, the lane runs again.
    const predicate = parsePredicate(why);
    if (predicate && (!recover || recover.final) && await evalPredicate(predicate, { repo, io: { gh: ghc, pkgVersion: io.pkgVersion ?? registryPkgVersion } }) === true) {
      try { await post("FORGE:DECISION", `## Decision: no needs-human\n**What**: the recorded premise \`${predicate.kind}:${predicate.arg}\` already holds, so the label was not applied.\n**Why**: the blocker named an external fact that has since changed.\n**Alternative**: label needs-human and wait for the sweep to clear it.`); } catch { /* best effort */ }
      return finish("deferred", `premise ${predicate.kind}:${predicate.arg} holds; re-queued instead of needs-human`, { retryInSeconds: 30 });
    }
    if (!recover || recover.final) try {
      let link = "";
      if (code === OUTCOME_CODES.BUILDER_BLOCKED) { // #4725: one owner ask, linked across issues
        const reg = await registerAsk({ repo, io: { gh: ghc }, issue, ask: why });
        if (reg.existing && (!recover || recover.final) && await duplicateAskIssue(reg.existing, [why, askText])) return finish("invalid", `only content is the owner ask of #${reg.existing}; closed as a duplicate`); // #4730
        link = reg.existing ? `Same owner ask as #${reg.existing} (one ask, linked): answering it unblocks this issue too.` : reg.entry ?? "";
      }
      // #5979: the second identical failure (same code and normalised detail as an earlier NEEDS_HUMAN/PARKED of this issue) parks with one summary, no recovery
      const sig = repeatSignature(code, why);
      const stoppable = repeatCounted(code); // #6231/#6243: non-stoppable codes do not count, except the deterministic REPEAT_COUNTED_CODES (admit.mjs)
      const identical = stoppable ? countIdentical(allComments(), sig, (c) => c?.__mine === true || isTrustedIssueComment(c)) + 1 : 1;
      if (shouldPark(identical)) {
        try { await post("FORGE:PARKED", summaryComment({ attempts: identical, code, detail: why, sig: `${sig}${await admitStamp(code)}` })); } catch (e) { labelFailed("comment", e); }
        try { await ghc(["issue", "edit", String(issue), "-R", repo, ...labelEditArgs("needs-human"), "--add-label", parkedLabel(OUTCOME_CODES.FAILURE_REPEATED)]); } catch (e) { labelFailed("label", e); }
        T.decisions.push(`Identical failure ${code} (${sig}) seen ${identical}x: parked as ${OUTCOME_CODES.FAILURE_REPEATED}, not relaunched`);
        return finish("needs-human", why, { code: OUTCOME_CODES.FAILURE_REPEATED, ...extra, ...(recover ? { recovery: true } : {}) }, OUTCOME_CODES.FAILURE_REPEATED);
      }
      const notes = [premiseAnnotation(predicate), closedEdgeNote(closedDeps), link, askNote].filter(Boolean).join("\n");
      try { await post("FORGE:NEEDS_HUMAN", `## Needs human\n${why}${notes ? `\n\n${notes}` : ""}${recoverUnlabelled ? `\n\n${laneRecoveryEvidence("needs-human", code, "")}` : ""}\n\nsig=${sig}${await admitStamp(code)}\n\n_${usageLine()}_`); } // #6206: the stamp (base head, input hash, code) lets the next admit see that nothing changed
      catch (e) { labelFailed("comment", e); }
      // #5423/#5755: an environment gap is the engine's to recover or hold on an env issue, so a first lane leaves the issue visible; a final recovery lane (no seam) still labels
      // #6336: the cause router picks the label: host capability -> host-task, a first contract.invalid -> re-plan (no label), base red -> none
      // #6679: an approved spend (trusted FORGE:DECISION) is not a block: no blocker label; host-task and needs-human never coexist
      const decisionApproved = allComments().some((c) => /FORGE:DECISION/.test(String(c?.body ?? "")) && (c?.__mine === true || isTrustedIssueComment(c)));
      const routed = routeEscalation({ code, final: Boolean(recover?.final), decisionApproved });
      if (!(!recover && ENV_ENGINE_OWNED_CODES.includes(code)) && routed.route !== ROUTES.REPLAN && routed.route !== ROUTES.BASE_RED && routed.route !== ROUTES.AGENT_DO) {
        try { await ghc(["issue", "edit", String(issue), "-R", repo, ...labelEditArgs(routed.label ?? "needs-human")]); }
        catch (e) { labelFailed("label", e); }
        if (routed.route === ROUTES.HOST_TASK) { try { await post("FORGE:HOST_TASK", `## Host task\nCause: ${why}\n\nA host-only capability or repo setting (for example a disabled workflow) is missing; set it on the host, then requeue.`); } catch { /* best effort */ } } // #6679: the real cause, so the host-task is actionable
      }
    } catch { /* best effort */ }
    return finish("needs-human", why, { code, ...extra, ...(recover ? { recovery: true } : {}) }, code);
  }

  // ---- stage notes: investigation.md, plan.md, implementation.md become their own comments ----
  const STAGES = [
    { key: "investigation", file: INVESTIGATION_FILE, marker: ["FORGE:INVESTIGATION", "FORGE:VALIDATE"], render: (md, ctx) => renderInvestigation(md, ctx.result) },
    { key: "implementation", file: IMPLEMENTATION_FILE, marker: ["FORGE:IMPLEMENTATION"], render: (md, ctx) => renderImplementation(md, ctx.result, { branch, files: ctx.files }) },
  ];
  const posted = {}; // key -> comment url (or "" when posted without a link)
  let frozenPreserve = null; // R4: the frozen contract's preserve rows, rendered into the implement prompt's final checklist
  let stampHash = null; // #5333: the frozen contract hash the stage notes are stamped with (set before the implement call)
  const stageBad = {}; // key -> true while the stage file on disk carries another issue's or contract's stamp
  const readStage = async (st) => {
    let md = null;
    try { md = await io.fs.read(`${wt}/${st.file}`); } catch { return null; }
    const c = checkStamp(md, { issue, hash: st.key === "implementation" ? stampHash : null });
    if (c.ok) { delete stageBad[st.key]; return c.md; }
    if (!stageBad[st.key]) { ev({ event: "STAGE_STAMP_MISMATCH", file: st.file, reason: c.reason }); T.anomalies.push(`${st.file} not posted: ${c.reason} (another lane's file, e.g. a git stash pop)`); }
    stageBad[st.key] = true;
    return null;
  };
  /** #5333: after the builder's final turn, a note posted live whose file now carries a foreign stamp is re-rendered from result.json. */
  async function recheckStages(keys) {
    for (const key of keys) {
      if (!(key in posted)) continue;
      await readStage(STAGES.find((x) => x.key === key));
      if (stageBad[key]) await upsertStage(key);
    }
  }
  const usableMd = (md) => sanitizeMd(md).replace(/\s+/g, " ").length >= 20;
  const stageFiles = async () => {
    const out = String(await git(["diff", "--name-only", `${base}...HEAD`]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean);
    if (out.length) return out;
    return String(await git(["diff", "--name-only", "HEAD"]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean);
  };
  async function postStage(st, result, md) {
    const files = st.key === "implementation" ? await stageFiles() : [];
    const url = await post(st.marker, st.render(md, { result, files }));
    posted[st.key] = url ?? "";
  }
  /** Re-render a stage note that changed after a resume: edit the posted comment in place; post it when it was never posted or the edit fails. */
  async function upsertStage(key) {
    const st = STAGES.find((x) => x.key === key);
    const id = /#issuecomment-(\d+)/.exec(posted[key] ?? "")?.[1];
    const res = await readResult(), md = await readStage(st);
    if (id) {
      const files = key === "implementation" ? await stageFiles() : [];
      const marks = st.marker.map((m) => `<!-- ${m} -->`).join("\n");
      try { await ghw(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${id}`, "-f", `body=${capComment(`${marks}\n${st.render(usableMd(md) ? md : null, { result: res, files })}`)}`]); return; } catch { /* fall back to a new comment */ }
    }
    delete posted[key];
    await flushStages(res, [key]);
  }
  /** Post stage notes in order that exist, are stable (mtime unchanged for stableMs) and not yet posted. */
  const seen = {};
  let liveKeys = ["investigation"]; // which stage notes the running builder call may publish live (plan: investigation; implement: implementation)
  async function livePoll() {
    for (const st of STAGES) {
      if (!liveKeys.includes(st.key)) continue;
      if (st.key in posted) continue;
      let m = null;
      try { m = await io.fs.stat(`${wt}/${st.file}`); } catch { m = null; }
      if (!m) return;
      const e = seen[st.key];
      if (!e || e.mtime !== m.mtimeMs) { seen[st.key] = { mtime: m.mtimeMs, since: Date.now() }; return; }
      if (Date.now() - e.since < (o.stableMs ?? 2000)) return;
      const md = await readStage(st);
      if (!usableMd(md)) return;
      try { await postStage(st, null, md); } catch { return; }
    }
  }
  /** Post whatever was not posted live, in order; a missing file falls back to the result.json fields. */
  async function flushStages(result, keys) {
    for (const st of STAGES) {
      if (!keys.includes(st.key) || st.key in posted) continue;
      const md = await readStage(st);
      if (!usableMd(md)) {
        if (!result && st.key === "investigation") continue; // nothing to render
        T.anomalies.push(`${st.file} missing or empty: rendered from result.json`);
      }
      await postStage(st, result, md);
    }
  }

  /** Verification worker cap for this call (#4182): an operator-set positive int wins, else cores / live lanes; null when unknown. */
  function verifyParallelism() {
    const set = String(process.env.FORGE_HOST_PARALLELISM ?? "").trim();
    if (/^\d+$/.test(set) && Number(set) > 0) return set;
    if (!io.host?.cores) return null;
    try { return String(hostParallelism({ cores: quotaCores({ cores: io.host.cores(), read: (f) => (io.host.readFile ?? readFileSync)(f, "utf8"), env: process.env }), lanes: io.host.activeLanes?.() })); } catch { return null; }
  }
  /**
   * #4325: the lane env every engine-run command shares with the builder: shared package-manager stores (#4220), the run
   * TMPDIR (#4104), FORGE_HOST_PARALLELISM (#4182) and the pinned toolchain (#4163); the engine's own keys win over the stores.
   */
  let signoffEnv = {};
  const SIGNOFF_HOOK = '#!/bin/sh\nid=$(git var GIT_COMMITTER_IDENT 2>/dev/null | sed \'s/>.*/>/\')\ncase "$id" in ""|*@localhost\\>) ;; *) git interpret-trailers --in-place --if-exists addIfDifferent --trailer "Signed-off-by: $id" "$1" ;; esac\n';
  /** #5437: builder commits are signed off when made (a worktree commit-msg hook via GIT_CONFIG_*, the repo's own hooks chained), so signOffUnpushed finds nothing to rewrite. Best effort: without it the rewrite stays the fallback. */
  async function installSignoffHook() {
    if (!runTmp || !io.fs?.list || !io.runCommand) return;
    try {
      const orig = String(await git(["rev-parse", "--git-path", "hooks"])).trim(), abs = isAbsPath(orig) ? orig : `${wt}/${orig}`, dir = `${runTmp}/hooks`;
      const q = (x) => `'${String(x).replace(/'/g, "'\\''")}'`, own = ((await io.fs.list(abs)) ?? []).filter((n) => n && !n.endsWith(".sample"));
      for (const n of own.filter((x) => x !== "commit-msg")) await io.fs.write(`${dir}/${n}`, `#!/bin/sh\nexec ${q(`${abs}/${n}`)} "$@"\n`);
      await io.fs.write(`${dir}/commit-msg`, `${SIGNOFF_HOOK}${own.includes("commit-msg") ? `exec ${q(`${abs}/commit-msg`)} "$@"\n` : "exit 0\n"}`);
      const x = await io.runCommand({ command: `chmod +x ${q(dir)}/*`, cwd: wt, timeoutMs: 10000, env: laneEnv() }), r = x?.r ?? x;
      if (r?.exit) throw new Error("chmod failed");
      signoffEnv = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: dir };
      ev({ event: "SIGNOFF_HOOK", dir });
    } catch { signoffEnv = {}; }
  }
  /** #5917: tool user-config redirected into the run dir (created once), beneath every engine key; {} without a run dir. */
  let laneCfgEnv = null, laneCfgDir = null;
  function laneCfg() { if (!runTmp) return {}; if (laneCfgDir !== runTmp) { laneCfgDir = runTmp; laneCfgEnv = laneConfigEnv({ dir: runTmp }); } return laneCfgEnv; }
  function laneEnv() {
    let deps = {};
    try { deps = io.deps?.env?.() ?? {}; } catch { deps = {}; }
    const par = verifyParallelism();
    return { ...laneCfg(), ...deps, ...(runTmp ? { TMPDIR: runTmp } : {}), ...(par ? { FORGE_HOST_PARALLELISM: par } : {}), FORGE_LANE_WORKTREE: "1", ...laneGitEnv, [FORGEDOCK_CHECKS_VAR]: CHECKS_CLI, [FORGEDOCK_ENTRY_VAR]: FORGEDOCK_CLI, ...sandboxEnv, ...(toolchain?.env ?? {}) }; // #5333: the hook denies git stash where this is set; #5825: git in a lane child never walks up out of the worktree
  }
  /** #5168: a failed claude login ends the lane `deferred` `backend.auth`, held per account by the batch (never the relaunch or the breaker). */
  const authDeferral = (e, account = null) => Object.assign(e, { deferCode: OUTCOME_CODES.BACKEND_AUTH, retryInSeconds: AUTH_RETRY_SECONDS, backendId: laneBackendId(process.env, rotator), ...cliDeferFacts(e, account),
    deferDetail: `claude CLI authentication failed (login expired or invalid); held until the login is fixed${cliDetail(e, account)}: ${String(e?.message ?? e).split("\n")[0].slice(0, 300)}` });
  /** #5762: a claude exit that never reached the API and was no login failure: a short capped retry, no account hold. */
  const cliFailedDeferral = (e, account = null) => Object.assign(e, { deferCode: OUTCOME_CODES.BACKEND_CLI_FAILED, retryInSeconds: CLI_FAILED_RETRY_SECONDS, ...cliDeferFacts(e, account),
    deferDetail: `claude CLI exited without reaching the API${cliDetail(e, account)}; retried shortly: ${String(e?.message ?? e).split("\n")[0].slice(0, 300)}` });
  /** #5236: no account has room: the lane ends deferred `quota.exhausted` (earliest reset) and emits QUOTA_EXHAUSTED, never a spawn or a far pause. */
  const exhaustedStop = (e, x, role) => { ev({ event: "QUOTA_EXHAUSTED", phase: role, earliestReset: x.earliestReset }); return exhaustedDeferral(e, { earliestReset: x.earliestReset, backendId: laneBackendId(process.env, rotator), now: now() }); };
  /** Runner call with the per-run TMPDIR and FORGE_HOST_PARALLELISM; a usage limit pauses and resumes the same step, or defers past the cap (#4101). */
  let firstSession = false, setupWait = null, firstCallAt = null, packDoneAt = null, spawnLogged = false; // #5434
  async function callRunner(args) {
    if (!issueCap) return runSession(args);
    issueCap.take(args.role); // #7033: throws once the issue has reached its cap; a reviewer reserves its slot here
    if (args.role === "builder") return runSession(args); // its session cost is cumulative over resumes: attempt() adds the delta
    let cost = null;
    try { const res = await runSession(args); cost = num(res?.costUsd); return res && typeof res === "object" ? { ...res, capCounted: true } : res; }
    catch (e) { cost = e?.usage ? estimateCostUsd(e.usage, e.streamModel ?? args.model) : null; throw e; }
    finally { issueCap.spend(cost); issueCap.save(); }
  }
  async function runSession(args) {
    let pauses = 0, rotations = 0, pinned = null, credTries = 0;
    if (!firstSession) { firstSession = true; firstCallAt = now(); ev({ event: "FIRST_SESSION", ms: firstCallAt - t0, role: args.role ?? null, ...(packDoneAt != null ? { since_context_pack_ms: firstCallAt - packDoneAt } : {}) }); } // #5434: lane start to the first model session
    for (;;) {
      if (smartRotator && !pinned) { const x = poolExhausted(rotator, laneLimited); if (x) throw exhaustedStop(new Error("no account has capacity"), x, args.role); } // #5236: the shim would fall back to the default profile
      // #4181: every Docker resource the builder creates carries the lane's ownership labels (same batch/lane as the ledger).
      const labels = dockerLabels({ batch: o.batchId ?? "adhoc", lane: `lean-${issue}`, issue, expires: now() + LEDGER_TTL_MS }).join(" ");
      // #4169: heavy shims first on PATH; the phase/issue/priority label each heavy step's slot and wait record.
      const heavy = heavyEnv ? { ...heavyEnv, FORGE_LANE_PHASE: args.role === "builder" ? stage : String(args.role ?? "step"), FORGE_LANE_ISSUE: String(issue), FORGE_LANE_PRIORITY: String(lanePriority()) } : {};
      const lp = args.profile === "narrow" && laneProfile.name !== "full" ? "narrow" : laneProfile.name, profEnv = lp === "full" ? {} : { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ...(lp === "lane" || lp === "narrow" ? { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" } : {}) };
      const system = lp === "lane" && !args.resume && !args.noTools ? [args.system, laneProfile.text].filter(Boolean).join("\n\n") : args.system;
      // #5205: capture the account the run uses (the shim exports it, then execs claude) and pin a rotation relaunch.
      let account = pinned?.account ?? null;
      let watch = null; // #5268: the shim execs claude (same pid) after spawn, so keep reading until the account shows
      const spawnHook = smartRotator ? { onSpawn: (child, ...rest) => { if (account === null && !watch) { const pid = child?.pid ?? child; watch = watchAccount(() => rotator.accountOfPid(pid), { onFound: (a) => { account = a; } }); } return args.onSpawn?.(child, ...rest); } } : {};
      const pin = pinned ? { ...(pinned.bin ? { bin: pinned.bin } : {}) } : {};
      try { const res = await io.runner({ ...(o.apiRoles?.length ? { apiRoles: o.apiRoles, apiFallback: o.apiFallback ?? "cli" } : {}), ...args, ...spawnHook, ...pin, system, env: { ...laneEnv(), ...signoffEnv, FORGE_DOCKER_LABELS: labels, COMPOSE_PROJECT_NAME: `forgedock-lane-${issue}`, ...(runTmp ? { CLAUDE_CODE_TMPDIR: runTmp } : {}), ...(toolchain?.env ?? {}), ...heavy, ...profEnv, ...(pinned?.env ?? {}) } }); watch?.stop(); return res; }
      catch (e) {
        watch?.stop(); watch?.refresh(); // #5268: the account the shim exec'd, read before the limited child is gone or now
        let epoch = Number.isFinite(e?.resetAtEpochMs) ? e.resetAtEpochMs : null;
        if (e?.authFailure === true && e.usageLimit !== true && epoch === null) { const x = smartRotator ? poolExhausted(rotator, laneLimited) : null; throw x ? exhaustedStop(e, x, args.role) : authDeferral(e, account); } // #5236: an auth failure with no account room is exhaustion // #5168: an account condition, never engine-error
        if (e?.cliFailed === true && e.usageLimit !== true && epoch === null) throw cliFailedDeferral(e, account); // #5762
        if (!(e?.usageLimit === true || epoch !== null)) throw e;
        if (smartRotator) { // #5205: exclude the limited account and relaunch the same args (resume kept) pinned to another, at once
          if (account !== null) { const until = epoch !== null && epoch > now() ? epoch : now() + DEFAULT_SESSION_LIMIT_WAIT_MS; laneLimited.set(account, until); try { rotator.markLimited(account, until); } catch { /* best effort */ } }
          let next = null;
          try { next = rotator.pick({ exclude: laneLimited }); } catch { next = null; }
          let size = 0; try { size = rotator.accounts.length; } catch { size = 0; }
          if (Number.isInteger(next?.account) && rotations < size) {
            rotations++; laneRotations++;
            ev({ event: "PHASE_ACCOUNT_ROTATED", phase: args.role, from: account, to: next.account });
            pinned = { account: next.account, bin: rotator.realClaude() ?? null, env: { CLAUDE_CONFIG_DIR: rotator.configDir(next.account) } };
            continue;
          }
          if (next && next.account === null) throw exhaustedStop(e, { earliestReset: Number.isFinite(next.earliestReset) ? next.earliestReset : null }, args.role); // #5236
        } else if (rotatorRetry(rotator, rotations)) { rotations++; laneRotations++; ev({ event: "PHASE_ACCOUNT_ROTATED", phase: args.role }); continue; } // #5094: same args (resume too), next account
        else if (!rotator && sandboxCred) {
          // The relay's own refusal (`usage limit hit; resets at <ISO>`): every router login is full. No account ran, so none is
          // reported; the lane ends quota.exhausted with the earliest reset, and the batch re-admits it then, by itself.
          if (poolFullReset(e?.resetAt) !== null) throw exhaustedStop(e, { earliestReset: poolFullReset(e.resetAt) }, args.role);
          if (credTries < SANDBOX_CRED_RETRIES) { // #5205: a sandbox reports the limit; the router hands the login with the most room
            credTries++;
            let r = null;
            try { r = await credExec(["claude", "--limited", epoch !== null ? String(Math.round(epoch / 1000)) : "unknown"]); } catch { r = null; }
            if (r?.status === 0) { laneRotations++; ev({ event: "PHASE_ACCOUNT_ROTATED", phase: args.role, via: "cs-cred" }); continue; }
            const full = poolFullReset(/resets at ([^\n;]+)/i.exec(String(r?.stderr ?? ""))?.[1]);
            if (full !== null) throw exhaustedStop(e, { earliestReset: full }, args.role); // every login full: wait for the earliest reset outside the sandbox
            credTries = SANDBOX_CRED_RETRIES; // relay unreachable or failed: the existing wait/defer
          }
        }
        const waitMs = epoch !== null && epoch > now() ? epoch - now() : DEFAULT_SESSION_LIMIT_WAIT_MS;
        if (pauses >= maxSessionLimitPauses || waitMs > sessionLimitMaxWaitMs) { e.deferUsageLimit = true; throw e; }
        pauses++; pinned = null; credTries = 0; // after the wait the shim (or the relay) picks again
        ev({ event: "PHASE_RATE_LIMITED", phase: args.role, resetAt: epoch, resetAtDisplay: e.resetAt ?? null, waitMs });
        onProgress({ event: "phase_paused", phase: args.role, reason: "session-limit", detail: `session limit hit; pausing until ${e.resetAt || new Date(now() + waitMs).toISOString()}` });
        const limitedAt = now();
        await sleep(waitMs);
        phaseLedger.addWait(args.role === "review" ? "review" : stage, "rate_limit", now() - limitedAt); // #5349
      }
    }
  }

  /** git push with transient retry (#4114): 4 attempts; permission/protected-branch rejections fail at once. */
  /** #4651: the commits a push would add are signed off with the lane identity first (placeholder or unsigned ones are rewritten; pushed ones never). */
  const signOffUnpushed = async () => {
    try {
      const r = await ensureSignedOff({ git, lane, branch });
      if (r.rewritten) { T.decisions.push(`Rewrote ${r.rewritten} unpushed commit(s) with the lane identity and a sign-off (placeholder author or no Signed-off-by, #4651)`); ev({ event: "DCO_SIGNOFF_REWRITE", count: r.rewritten, ...(r.dirty ? { dirty: r.dirty } : {}) }); }
    } catch (e) { throw Object.assign(e, e?.noIdentity === true ? { laneCode: OUTCOME_CODES.CI_DCO } : { engineCode: OUTCOME_CODES.ENGINE_DCO_REWRITE }); } // #4997: a failed rewrite is mechanical (engine-error, recoverable), only a missing identity is a human block
  };
  /** #5202: the lane's own pushed checkpoints a fresh session amended are merged in (-s ours) so the push stays a fast-forward. */
  const reconcileLaneBranch = async () => {
    const r = await reconcileCheckpoints({ git, branch });
    if (r.state === "reconciled") {
      ev({ event: "CHECKPOINT_RECONCILED", count: r.commits.length, sha: r.sha });
      T.decisions.push(`origin/${branch} held ${r.commits.length} pushed checkpoint commit(s) the lane had rewritten locally: merged in (-s ours, ${r.sha.slice(0, 10)}) so the push stays a fast-forward`);
    } else if (r.state === "foreign" || r.state === "error") ev({ event: "CHECKPOINT_RECONCILE_SKIPPED", state: r.state, ...(r.commits ? { commits: r.commits.length } : {}), ...(r.error ? { error: r.error } : {}) });
    return r;
  };
  const stopHeld = (what, m) => {
    ev({ event: "LANE_SUSPENDED", what, reason: "held" });
    throw Object.assign(new Error(`refusing to ${what}: the issue is held`), { deferCode: "lane.suspended", deferDetail: `stopped before ${what}: the issue is held by the operator (${m.batch ?? "batch"}); its work is saved on ${branch} and continues after --release` });
  };
  /** #6996: an operator hold placed after the lane claimed the issue stops it at its next step (a builder session, a split), not only at push and merge. */
  const heldStop = async (what) => {
    if (!o.batchId || !io.projector?.readState || !leaseState || finishing) return;
    let m = null;
    try { m = (await io.projector.readState(issue))?.suspend; } catch { return; /* unreadable: fail open; push and merge check again */ }
    if (m?.reason === "held" && (!m.batch || m.batch === o.batchId)) stopHeld(what, m);
  };
  /** #6008: a batch-dispatched lane re-reads its FORGE:STATE before it pushes or merges. No current lease of its batch, or a dispatcher hold/pause marker (`suspend`), suspends it (deferred, sandbox kept for adopt). Lanes without a batch (run-issue, tests) are not guarded. */
  const suspensionGuard = async (what) => {
    if (!o.batchId || !io.projector?.readState || !leaseState) return;
    let st = null;
    try { st = await io.projector.readState(issue); } catch { return; /* unreadable: fail open like admission */ }
    if (!st) return; // no FORGE:STATE readable at all: unknown, fail open
    const l = st?.lease, mine = l && (l.by === agentId || l.batch === o.batchId);
    const ownMarker = st?.suspend && (!st.suspend.batch || st.suspend.batch === o.batchId); // #6447: another batch's marker is stale for this lane
    const why = ownMarker && !keptMarkerSatisfied(st.suspend, markerOpts()) ? `the issue is ${st.suspend.reason ?? "held"} by the dispatcher (${st.suspend.batch ?? "batch"})` // #6400: a kept-for-adopt marker of this lane's own batch is satisfied by its own (re)launch
      : !l ? "no dispatcher lease is current" : l.until <= now() ? "the dispatcher lease expired" : !mine && !gone(l) ? `the lease belongs to ${l.batch ?? l.by}, not batch ${o.batchId}` : null;
    if (!why) return;
    if (ownMarker && st.suspend.reason === "held") { if (what === "push" && exiting) return; /* #6996: the exit checkpoint of a held lane still saves its work to the lane branch */ stopHeld(what, st.suspend); }
    ev({ event: "LANE_SUSPENDED", what, reason: why });
    throw Object.assign(new Error(`refusing to ${what}: ${why}`), { deferCode: "lane.suspended", deferDetail: `suspended before ${what}: ${why}; the sandbox is kept for adopt` });
  };
  // #6844: set when the worktree was added --detach (branch checked out in another worktree, #6765): the local branch ref is then NOT the lane's HEAD, so a push names HEAD explicitly
  let detachedLane = false;
  const gitPush = async (args) => {
    if (detachedLane && !args.includes("--delete")) args = args.map((a) => a === branch ? `HEAD:refs/heads/${branch}` : a);
    if (deletionRefusal && !args.includes("--delete")) throw Object.assign(new Error(deletionRefusal), { engineCode: OUTCOME_CODES.ENGINE_ERROR }); // #5819
    await assertConfined(`git ${args.join(" ").slice(0, 80)}`); // #5825
    if (!args.includes("--delete")) await suspensionGuard("push"); // #6008
    if (probesState?.probes && !args.includes("--delete")) { // #6713: probes.json is read-only for the lane
      const cur = (() => { try { return readFileSync(join(wt, PROBES_FILE), "utf8"); } catch { return null; } })();
      const changed = String(await git(["diff", "--name-only", `${base}...HEAD`]).catch(() => "")).split("\n").filter(Boolean);
      const bad = probesEdited({ hash: probesState.hash, current: cur, changed });
      if (bad.length) { ev({ event: "PROBES_EDITED", problems: bad, enforced: parseProbesMode(o.verify?.probes) === "enforce" }); if (parseProbesMode(o.verify?.probes) === "enforce") throw Object.assign(new Error(`The lane edited its read-only acceptance probes: ${bad.join("; ")}`), { engineCode: OUTCOME_CODES.ENGINE_ERROR }); }
    }
    if (!args.includes("--delete")) { await untrackToolState({ git, base, ev, keep: await keepPaths(), maxBytes: maxFileBytes(io.env ?? process.env) });
      await reconcileLaneBranch();
      try { await signOffUnpushed(); }
      catch (e) { // #4905: a failed rewrite must not cost the lane's finished commits: push them as-is before reporting; #5047: to a salvage ref, never the lane branch (the sign-off range excludes origin/<branch>)
        if (!e?.noIdentity) { try { const sha = String(await git(["rev-parse", "HEAD"])).trim(), ref = salvageBranch(issue, sha); await git(["push", "origin", `${sha}:refs/heads/${ref}`]); laneHead = { branch, sha, pushedTo: ref }; ev({ event: "DCO_RESCUE_PUSH", branch: ref }); } catch (pe) { ev({ event: "DCO_RESCUE_PUSH_FAILED", error: String(pe?.message ?? pe).slice(0, 200) }); } }
        throw e;
      }
    } // #4590: never push .forge-lean/ or tool caches this branch added
    try { return await retrying(() => git(args), { transient: PUSH_TRANSIENT_RE, permanent: PUSH_PERMANENT_RE, attempts: 4, sleep: sleepFn, random }); }
    catch (e) {
      if (!args.includes("--delete") && GH001_RE.test(`${e?.stderr ?? ""}\n${e?.message ?? ""}`)) { // #6924: an oversize blob is in the unpushed commits: drop it, push once more
        const dropped = await dropOversize({ git, base, cap: maxFileBytes(io.env ?? process.env), ev });
        if (dropped.length) { try { await signOffUnpushed(); return await git(args); } catch (e2) { e = e2; } }
      }
      if (e?.transientExhausted) { e.deferCode = OUTCOME_CODES.PUSH_TRANSIENT; e.deferDetail = `git push kept failing transiently after 4 attempts: ${String(e?.stderr ?? e?.message ?? e).slice(0, 300)}`; }
      else if (e?.permanent) e.pushRejected = true;
      throw e;
    }
  };

  /** After a timeout/idle kill: commit uncommitted work as a checkpoint and push the lane branch so a rerun resumes from it (#4112). */
  async function checkpoint(reason) {
    if (deletionRefusal) { ev({ event: "CHECKPOINT_SKIPPED", reason, why: "an earlier checkpoint refused tracked-file deletions (#5819): nothing is pushed" }); return false; }
    if (confineRefusal) { ev({ event: "CHECKPOINT_SKIPPED", reason, why: "the lane folder is not a confined worktree (#5825): nothing is staged or pushed" }); return false; }
    try {
      await assertConfined(`checkpoint after ${reason}`); // #5825: before `git status`/`add -A` touch any index
      const dirty = String(await git(["status", "--porcelain"])).trim();
      if (dirty) {
        await git(["add", "-A"]);
        // #5819: deletions of base-tracked files outside the deliverables are never committed: unstaged, restored, and the lane ends engine-error unpushed
        let keep = []; // the contract's deliverables (read here: keepPaths is declared further down)
        try { keep = (JSON.parse(await io.fs.read(`${wt}/${CONTRACT_FILE}`))?.deliverables ?? []).map((d) => d?.path).filter((x) => typeof x === "string"); } catch { /* no contract yet: nothing is a deliverable */ }
        const dg = await guardStagedDeletions({ git, base, keep, max: o.checkpointMaxDeletions ?? maxForeignDeletions(io.env ?? process.env) });
        if (dg.refused) {
          deletionRefusal = deletionEvidence(dg, `checkpoint after ${reason}`);
          ev({ event: "CHECKPOINT_DELETIONS_REFUSED", reason, deleted: dg.deleted.length, foreign: dg.foreign.length, sample: dg.foreign.slice(0, 20), restored: Boolean(dg.restored), ...(dg.error ? { error: dg.error } : {}) });
          T.anomalies.push(deletionRefusal);
        }
        if (await unstageToolState(git, { keep, ev, maxBytes: maxFileBytes(io.env ?? process.env) })) await git(["commit", "--no-verify", "-m", `wip(forge): checkpoint after ${reason}`]); // #4590: tool state is never staged
        if (deletionRefusal) { ev({ event: "CHECKPOINT", reason, dirty: true, pushed: false, refused: true }); return false; } // committed locally, never pushed; the worktree is kept
      }
      const ahead = String(await git(["diff", "--name-only", `${base}...HEAD`])).trim();
      if (ahead) { laneHead = { branch, sha: String(await git(["rev-parse", "HEAD"])).trim(), pushedTo: null }; await gitPush(["push", "-u", "origin", branch]); laneHead.pushedTo = branch; }
      ev({ event: "CHECKPOINT", reason, dirty: Boolean(dirty), pushed: Boolean(ahead) });
      return true;
    } catch (e) { ev({ event: "CHECKPOINT_FAILED", reason, error: String(e?.message ?? e).slice(0, 300) }); return laneHead ? await rescuePush(reason, e?.pushRejected || e?.engineCode === OUTCOME_CODES.ENGINE_DCO_REWRITE) : false; }
  }
  /** #4958: the normal push failed (sign-off rewrite, rejection): push HEAD as is to the lane branch, else to a salvage branch, so a torn-down remote sandbox never takes the commits with it. */
  async function rescuePush(reason, rejected) {
    if (deletionRefusal || confineRefusal) return false; // #5819: never push past a refused checkpoint; #5825: nor from an unconfined folder
    // #5014: gitPush untracks tool state and rewrites unpushed commits for DCO before it pushes, so HEAD may have moved since the capture
    try { const now = String(await git(["rev-parse", "HEAD"])).trim(); if (now) laneHead.sha = now; } catch { /* keep the captured sha */ }
    // a rejected lane-branch push (protected branch, permissions) would be rejected again: go straight to the salvage branch
    for (const ref of [...(rejected ? [] : [branch]), salvageBranch(issue, laneHead.sha)]) {
      try {
        await git(["push", "origin", `${laneHead.sha}:refs/heads/${ref}`]);
        laneHead.pushedTo = ref;
        ev({ event: "CHECKPOINT_RESCUED", reason, ref, sha: laneHead.sha });
        return !String(await git(["status", "--porcelain"])).trim(); // an uncommitted remainder keeps the worktree
      } catch (e) { ev({ event: "CHECKPOINT_RESCUE_FAILED", reason, ref, error: String(e?.message ?? e).slice(0, 300) }); }
    }
    return false;
  }
  /** #4958: where the lane's commits ended up, for the terminal comment, RUN_TERMINAL and the returned result. */
  async function reportLaneHead(reason) {
    if (!laneHead || reason === "merged") return;
    const { branch: b, sha, pushedTo } = laneHead;
    const line = pushedTo ? `Lane commits pushed: branch \`${pushedTo}\` at ${sha.slice(0, 10)}; a rerun or --requeue resumes from it` : `Lane commits NOT pushed: ${sha.slice(0, 10)} on \`${b}\` exists only in this lane's worktree and is lost if its sandbox is torn down`;
    T.anomalies.push(line);
    if (!["invalid", "needs-human", "budget-exceeded"].includes(reason)) { try { await post("FORGE:LANE_BRANCH", `## Lane branch\n${line}`); } catch { /* best effort */ } }
  }
  const CONTINUE_NOTE = "\n\nThe branch already holds work from an earlier session that was interrupted (see the latest `wip(forge): checkpoint` commit). Continue from it: read `git log` and `git diff origin/BASE...HEAD`, do not start over. The checkpoint commit is already pushed: do not amend, reword, squash, reset or rebase existing commits; add new commits on top.";
  const recoverNote = () => (recover ? `\n\nRecovery pass (${recover.code}): ${(RECOVER_HOW[recover.code] ?? "an earlier run ended needs-human for a mechanical reason; resolve it").replaceAll("BASE", lane)}.` : "");
  const PLAN_RERUN_NOTE = "\n\nThis is a rerun: the branch already holds commits from an earlier run. Read `git log` and `git diff origin/BASE...HEAD` to see what exists, but plan against the issue itself. This step is still planning only: do not edit code, do not commit, and do not write the result file unless the issue is invalid, already fixed or blocked.";
  const SALVAGE_NOTE = "\n\nAn earlier run on this issue stopped with uncommitted work, saved at `REF` (not on the branch). Inspect it with `git diff HEAD REF --stat` and reuse what fits the contract (`git checkout REF -- <path>`) instead of rewriting it.";
  const RERUN_NOTE = `\n\nThis is a rerun: the branch already holds commits from an earlier run. Read \`git log\` and \`git diff origin/BASE...HEAD\`, verify that work against the contract, complete what is missing, ${vcfg.mode === "ci" ? "re-run the light checks (the engine verifies on CI)" : "re-run every validate command"} and write the result file. Do not start over.`;

  /**
   * Continuous admission (#4115): while the builder runs, pause its process group when the host is over the ceiling, resume
   * when under. Since #4169 the ceiling is the mem/tmp floors (load average only when configured); paused time is a wait.
   */
  function startGovernor(control) {
    if (!io.host || o.governor === false || o.admission?.enabled === false) return { stop() {} };
    const pollMs = o.governorPollMs ?? 15000, maxPauseMs = o.maxPauseMs ?? 600000;
    let stopped = false, paused = false, forced = false, pausedAt = 0, wake = null, t = null;
    const loop = (async () => {
      while (!stopped) {
        await new Promise((res) => { wake = res; t = setTimeout(res, pollMs); });
        clearTimeout(t);
        if (stopped) break;
        let ok = true;
        try { ok = (await checkAdmission({ cfg: o.admission, host: io.host })).ok; } catch { ok = true; }
        const nowMs = Date.now();
        if (!ok && !paused && !forced && control.pause) { if (control.pause()) { paused = true; pausedAt = nowMs; ev({ event: "LANE_PAUSED", reason: "host over ceiling" }); onProgress({ event: "phase_paused", phase: "builder", reason: "host-busy", detail: "host over the admission ceiling; lane paused" }); } }
        else if (ok && paused) { control.resume?.(); paused = false; forced = false; addWait(stage, nowMs - pausedAt, 0, "host_load"); ev({ event: "LANE_RESUMED", reason: "host recovered" }); }
        else if (ok) forced = false;
        else if (paused && nowMs - pausedAt >= maxPauseMs) { control.resume?.(); paused = false; forced = true; addWait(stage, nowMs - pausedAt, 0, "host_load"); ev({ event: "LANE_RESUMED", reason: "max pause reached" }); }
      }
    })();
    return { async stop() { stopped = true; wake?.(); clearTimeout(t); await loop; if (paused) { control.resume?.(); paused = false; addWait(stage, Date.now() - pausedAt, 0, "host_load"); } } };
  }

  /** A timeout restart starts a fresh session; by default it continues the implementation against the frozen contract. */
  let facts = null; // #4272: path of an optional .forge/repo-facts.json (worktree, then main checkout), cited in builder prompts
  const tcOpts = () => ({ toolchain: toolchain?.summary ?? null, sparse, ...(facts ? { facts } : {}), stamp: stampText({ issue, hash: stampHash }), preserve: frozenPreserve });
  let hotFacts = null; // forge#4195: scripts/hotspots.sh facts for the files the issue names, read once before the plan call
  let enumList = []; // #4322: tests enumerating the members of the paths the issue names, read once before the plan call
  let bindNote = ""; // #6335: the approved FORGE:DESIGN_SPEC and decisions for a fresh plan, carried into the implement prompt
  let decisionsNote = ""; // #4901: trusted FORGE:DECISION comments newer than the frozen contract, "" otherwise
  let carriedPasses = []; // #5331: validate ids that passed on the resume head (resume digest); carried into the builder result while HEAD is unchanged
  let resumeNote = ""; // #4400: the resume digest of the last run (resume.mjs), "" on a first run or with context_pack off
  let uiOn = false; // #5330: the lane changes user-visible frontend (issue text, then contract deliverables): the design-system and visual self-check rules join its prompts
  const probesBlock = () => (probesState && parseProbesMode(o.verify?.probes) === "enforce" ? probesBuildBlock(probesState.probes) : "");
  const implementRestart = () => builderImplementPrompt(vcfg.mode, tcOpts()) + probesBlock() + seqBuildNote + hotspotBuildRule(hotFacts) + enumeratingBuildRule(enumList) + invariantsBuildRule(vcfg.invariants) + exploreBuildRule(exploreCfg) + uiBuildRule(uiOn, designConfig) + CONTINUE_NOTE.replace("BASE", lane) + resumeNote;
  /**
   * #5334: records a builder session that ended without its result line (kill, signal; #7056: a turn or context stop) as one attempt with an
   * estimated cost. `at` = its start; `resume` = the session it resumed, whose next reported total includes this attempt.
   */
  const killedAttempt = (n, e, opts, at, resume = null) => attempt("implement", n, { killed: true, sessionId: e.sessionId ?? e.cliSessionId ?? resume, usage: e.usage ?? null, turns: e.turns ?? null, tools: toolStats(e.toolUses), costUsd: null, durationMs: now() - at, model: e.streamModel ?? opts.model ?? laneModel() ?? null }, opts.mode, opts.trigger, opts.restartOf);
  async function flushInflight() {
    const cur = inflight;
    if (!cur || cur.flushed) return;
    cur.flushed = true;
    let snap = null; try { snap = cur.session.snapshot?.() ?? null; } catch { snap = null; }
    try { await killedAttempt(cur.n, snap ?? {}, cur.opts, cur.at); } catch { /* telemetry never blocks the teardown */ }
  }
  /** #4390: builder calls stopped at the context ceiling restart fresh; planning (and its corrections) run uncapped. */
  let laneCeiling = contextCeilingTokens ?? DEFAULT_CEILING; // #5346: set to the lane size's ceiling once the contract is frozen; #5829: model-aware when no explicit one
  let ceilingMeta = { source: contextCeilingTokens != null ? "explicit" : "default", window: null, share: null }; // recorded on CONTEXT_CEILING
  let ceilingExplicit = contextCeilingTokens != null || contextCeilingBySize != null; // #5829
  let laneModelInfo = null; // #5829: the routed model's static window and cache-read price (null = unknown: kill-and-restart at the ceiling)
  const UNCEILED = ["plan", "contract_correction", "block_correction"], CONTEXT_RESTARTS_MAX = 3, CONTEXT_COMPACT_MAX = 2;
  /** #5812: the planning session's last-turn context, the files it read and its final reply, for the route hand-off. */
  let planSession = null;
  const notePlanSession = (r, trigger) => { planSession = { endTokens: num(r.endTokens), read: [...new Set([...(planSession?.read ?? []), ...handoffFacts(r.toolUses).read])], text: trigger === "plan" ? String(r.text ?? "") : planSession?.text ?? "" }; };
  async function builder(n, prompt, resume, live = false, restart = implementRestart, opts = {}) {
    let timeoutRetries = 0, contextRestarts = 0, apiResumes = 0, p = prompt;
    opts = { ...opts };
    const ceiled = laneCeiling > 0 && !opts.noCeiling && !UNCEILED.includes(opts.trigger); // #5346: per-size ceiling; noCeiling = a restart is certain
    for (;;) {
      await heldStop("start a builder session"); // #6996
      // after CONTEXT_RESTARTS_MAX restarts the call runs uncapped: a loop guard, never a refusal of work
      opts.contextMax = ceiled && contextRestarts < CONTEXT_RESTARTS_MAX ? laneCeiling : 0;
      const budgeted = stage === "implement" && tb.on() && !opts.noTurnBudget; // #4392: the build and its restarts spend the implement turn budget; #6768: the thin builder has none (#6734)
      if (budgeted && tb.remaining() <= 0) return await budgetWrapup(n, opts);
      opts.turnMax = budgeted ? tb.remaining() : 0;
      let continued = null; // #5829: the cost gate lets the session run past the ceiling, up to the model's real limit
      if (opts.contextMax > 0 && laneModelInfo && !ceilingExplicit) { // an explicit ceiling is an override: the gate only moves a model-derived one
        const limit = Math.floor(laneModelInfo.window * REAL_LIMIT_SHARE);
        const g = restartDecision({ context: opts.contextMax, turnsLeft: budgeted ? tb.remaining() : 20, cachePrice: laneModelInfo.cacheRead ?? CACHE_READ_USD, restartCost: contextRestartCostUsd, window: laneModelInfo.window });
        if (g.action === "continue" && limit > opts.contextMax) { continued = { before: opts.contextMax, limit }; opts.contextMax = limit; ctxStats.continues++; ev({ event: "CONTEXT_CONTINUE", ceiling: continued.before, limit, continue_cost_usd: g.continueCost, restart_cost_usd: g.restartCost, trigger: opts.trigger ?? null }); }
      }
      try { const r = await builderOnce(n, p, resume, live, opts); if (continued && num(r?.endTokens) > continued.before) ev({ event: "CONTEXT_CONTINUED", tokens_before: continued.before, tokens_after: num(r.endTokens), limit: continued.limit }); return r; } catch (e) {
        if (e?.code === "CLI_TURNS") {
          await killedAttempt(n, e, opts, e.sessionAt ?? now(), resume); // #7056
          return await budgetWrapup(n, opts);
        }
        if (e?.apiError === true) { // #6105: the API ended the session after real work: resume the same session (worktree and commits kept) with backoff, never relaunch the lane
          const sid = e.cliSessionId ?? null;
          if (!sid || apiResumes >= API_RESUME_BACKOFF_MS.length) {
            ev({ event: "API_ERROR_RESUME_EXHAUSTED", session_id: sid, terminal_reason: e.cliTerminalReason ?? null, resumes: apiResumes, trigger: opts.trigger ?? null });
            T.anomalies.push(`builder session ended ${e.cliTerminalReason ?? "api_error"} ${sid ? `after ${apiResumes} resume(s)` : "with no session id to resume"}: lane deferred`);
            throw Object.assign(cliFailedDeferral(e), { deferDetail: `builder session ended ${e.cliTerminalReason ?? "api_error"} (transient API error) ${sid ? `and ${apiResumes} resume(s) of ${sid} failed` : "with no session id to resume"}; the branch keeps its commits; retried shortly${cliDetail(e)}` });
          }
          const waitMs = API_RESUME_BACKOFF_MS[apiResumes++]; laneApiResumes++;
          ev({ event: "API_ERROR_RESUME", session_id: sid, terminal_reason: e.cliTerminalReason ?? null, attempt: apiResumes, wait_ms: waitMs, trigger: opts.trigger ?? null });
          T.decisions.push(`Builder session ${sid} ended ${e.cliTerminalReason ?? "api_error"}: resuming the same session after ${Math.round(waitMs / 1000)}s (resume ${apiResumes}/${API_RESUME_BACKOFF_MS.length}), no relaunch`);
          await renew(); await sleep(waitMs); await renew();
          p = API_RESUME_PROMPT; resume = sid; opts.restartOf ??= opts.trigger ?? null; opts.trigger = "api_error_resume";
          continue;
        }
        if (e?.code === "CLI_CONTEXT") {
          contextRestarts++; ctxStats.restarts++;
          ev({ event: "CONTEXT_CEILING", context_tokens: e.context ?? null, ceiling: e.contextMax ?? laneCeiling, ceiling_source: ceilingMeta.source, window: ceilingMeta.window, window_share: ceilingMeta.share, real_limit: Boolean(continued), turns: e.turns ?? null, trigger: opts.trigger ?? null, restart: contextRestarts, last_tool: e.lastTool?.name ?? null });
          await killedAttempt(n, e, opts, e.sessionAt ?? now(), resume); // #7056
          await checkpoint("context ceiling");
          // #5829: compact the stopped session in place (the CLI's /compact on a resume) and continue it; any failure falls through to the digest restart
          if (e.sessionId && ctxStats.compactions < CONTEXT_COMPACT_MAX) {
            ctxStats.compactions++;
            let c = null; try { c = await builderOnce(n, "/compact", e.sessionId, live, { model: opts.model ?? null, mode: opts.mode ?? null, keepSession: true, trigger: "context_compact", restartOf: opts.restartOf ?? opts.trigger ?? null }); } catch { c = null; }
            const after = num(c?.endTokens);
            if (after != null && num(e.context) != null && after < e.context * 0.8) {
              ev({ event: "CONTEXT_COMPACTED", tokens_before: e.context, tokens_after: after, session_id: e.sessionId });
              T.decisions.push(`Builder session reached ${e.context} context tokens: compacted in place to ${after} and continued the same session`);
              p = "The session context was compacted. Continue the task from where you left off; .forge-lean/contract.json stays the authority and the work so far is checkpointed on the branch."; resume = e.sessionId; opts.restartOf ??= opts.trigger ?? null; opts.trigger = "context_compact_continue";
              contextRestarts--; ctxStats.restarts--; // a compaction is not a restart
              continue;
            }
            ev({ event: "CONTEXT_COMPACT_FAILED", tokens_before: e.context ?? null, tokens_after: after, session_id: e.sessionId });
          }
          T.decisions.push(`Builder session reached ${e.context ?? "?"} context tokens (ceiling ${laneCeiling}): checkpointed, restarted fresh from the contract, diff and last validate result`);
          p = restart() + await contextRestartNote(handoffFacts(e.toolUses, e.lastTool)); resume = null; opts.restartOf ??= opts.trigger ?? null; opts.trigger = "context_restart";
          continue;
        }
        if (["CLI_LANE_LIMIT", "CLI_IDLE", "CLI_TIMEOUT"].includes(e?.code) || isExternalKill(e)) { // #5334: a kill still spent tokens: record them before the checkpoint and retry
          if (!e.usageRecorded) await killedAttempt(n, e, opts, e.sessionAt ?? now(), resume);
        }
        if (e?.code === "CLI_LANE_LIMIT") { // #4690: the lane hit its own scope limit: a rerun hits it again, so typed needs-human (env.lane_limit), never engine-error
          ev({ event: "CLI_LANE_LIMIT", limit: e.limit ?? null, unit: e.unit ?? null });
          await checkpoint(`scope ${e.limit} limit`);
          e.laneCode = OUTCOME_CODES.ENV_LANE_LIMIT;
          e.message = `The lane hit its own ${e.limit === "memory" ? "MemoryMax (memory)" : "TasksMax (process count)"} scope limit and was stopped; work checkpointed to ${branch}. Raise engine.lane_limits.${e.limit === "memory" ? "memory_max" : "tasks_max"} in forge.yaml if the work is legitimate, or find the runaway step.`;
          throw e;
        }
        const hostKilled = isExternalKill(e); // #4518: SIGTERM/143 we did not send restarts like a timeout, and never ends engine-error
        if (!(hostKilled || e?.code === "CLI_IDLE" || e?.code === "CLI_TIMEOUT")) throw e;
        const idle = e.code === "CLI_IDLE";
        const reason = hostKilled ? "host kill" : idle ? "idle timeout" : "timeout";
        ev({ event: hostKilled ? "CLI_HOST_KILL" : idle ? "CLI_IDLE_KILL" : "CLI_TIMEOUT_KILL", reason, lastTool: e.lastTool ?? null, children: e.children ?? [],
          ...(idle ? { heavyQueue: e.heavyQueue ?? null, extended: e.extended === true } : {}) });
        await checkpoint(reason);
        if (timeoutRetries++ >= 1) { e.deferCode = hostKilled ? OUTCOME_CODES.CLI_HOST_KILLED : idle ? OUTCOME_CODES.CLI_IDLE : OUTCOME_CODES.CLI_TIMEOUT; e.deferDetail = `builder ${reason}; work checkpointed to ${branch}; rerun resumes from it. ${String(e.message).slice(0, 300)}`; throw e; }
        T.anomalies.push(`builder ${reason}: checkpointed, retried once`);
        T.decisions.push(`Builder ${reason}: uncommitted work checkpointed to the lane branch; retrying once from the checkpoint`);
        p = restart(); resume = splitPlan === true || !hostKilled || opts.trigger === "plan" ? null : (e.cliSessionId ?? sessionId ?? null); opts.restartOf ??= opts.trigger ?? null; opts.trigger = "timeout_restart"; // #6207: a host kill (not a hang) resumes the same session in the single-session lane instead of a cold restart
      }
    }
  }

  /** #4405: a silent builder is busy (idle window extended) while a child is a heavy step or its heavy-queue entry is queued/running. */
  function sessionBusy(children) {
    const work = children.filter((c) => isHeavyProcess(c.cmd));
    let heavyQueue = null;
    try { heavyQueue = io.heavy?.lane?.(children.map((c) => c.pid)) ?? null; } catch { heavyQueue = null; }
    return work.length || heavyQueue?.queued > 0 || heavyQueue?.running > 0 ? { children: work, heavyQueue } : null;
  }

  /** opts (#4363): {model, mode, keepSession, trigger and restartOf (#4362)}; a fresh fix session keeps the build session id for a fallback resume. */
  async function builderOnce(n, prompt, resume, live = false, { model = null, mode = null, keepSession = false, trigger = null, restartOf = null, contextMax = 0, turnMax = 0, profile = null } = {}) {
    onProgress({ event: "phase_enter", phase: "build" });
    await renew();
    if (wtCreated && io.fs.exists && !(await io.fs.exists(wt))) throw Object.assign(new Error("lane worktree is gone"), { deferCode: OUTCOME_CODES.RUN_INTERRUPTED, deferDetail: `worktree ${wt} no longer exists; no builder session starts in it, a rerun recreates it` }); // #5333
    const lock = await takeBranchLock();
    try { return await builderSession(); } finally { try { lock?.release(); } catch { /* best effort */ } }
    async function builderSession() {
    const control = {};
    const governor = startGovernor(control);
    let spawned = null;
    const onSpawn = (child) => { if (!spawnLogged && firstCallAt != null) { spawnLogged = true; ev({ event: "LANE_SETUP_TIMING", step: "cli_init", ms: now() - firstCallAt }); } // #5434: runner call to process spawn
      if (Number.isSafeInteger(child?.pid) && !finishing) { spawned = child.pid; ledgerDo((l) => l.register("pid", child.pid, { marker: basename(String(child.spawnfile ?? "")) || null })); } };
    const session = {}, cur = inflight = { n, session, at: now(), flushed: false, opts: { model, mode, trigger, restartOf } };
    const call = Promise.resolve(callRunner({ role: "builder", issue, cwd: wt, model: model ?? laneModel(), resume, system: "", prompt, control, ...(profile ? { profile } : {}), onSpawn, session, agents: explorerAgents(exploreCfg), rereadNudge: true,
      idleMs: Math.round(cliIdleMinutes * 60000), maxMs: Math.round(cliMaxMinutes * 60000), laneLimits, ...(contextMax > 0 ? { contextMax } : {}), ...(turnMax > 0 ? { turnMax } : {}),
      busy: sessionBusy, busyMs: Math.round(cliBusyMinutes * 60000),
      onIdleExtend: (info) => ev({ event: "CLI_IDLE_EXTENDED", children: info.children, heavyQueue: info.heavyQueue }) }));
    call.catch((err) => { if (err && typeof err === "object") { err.sessionAt = cur.at; if (cur.flushed) err.usageRecorded = true; } }); // #5334
    call.then(() => {}, () => {}).finally(() => { if (inflight === cur) inflight = null; if (spawned) ledgerDo((l) => l.release("pid", spawned)); });
    let r;
    call.catch(() => governor.stop());
    if (live && io.fs.stat) {
      let settled = false;
      const tracked = call.then((v) => { settled = true; return v; }, (e) => { settled = true; throw e; });
      tracked.catch(() => {});
      while (!settled) {
        let t;
        await Promise.race([tracked.catch(() => {}), new Promise((res) => { t = setTimeout(res, o.livePollMs ?? 1000); })]);
        clearTimeout(t);
        if (!settled) { try { await livePoll(); } catch { /* live posting is best effort */ } }
      }
      r = await tracked;
    } else { try { r = await call; } finally { /* governor stops below */ } }
    await governor.stop();
    await renew();
    await registerReported();
    if (r?.sessionId && !keepSession) sessionId = r.sessionId;
    if (r && UNCEILED.includes(trigger)) notePlanSession(r, trigger);
    await attempt("implement", n, profile && r ? { ...r, laneProfile: profile === "narrow" && laneProfile.name === "full" ? "full" : profile } : r, mode, trigger, restartOf, resume);
    onProgress({ event: "phase_exit", phase: "build", status: "committed" });
    return r;
    }
  }
  /** #5333: one writer per lane branch. A second session (a fix-up beside a recovery) waits for the holder, then defers `host.busy`. Fail-open when the shared git dir is unknown. */
  async function takeBranchLock() {
    let dir = null;
    try { const d = String(await io.git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: wt, env: laneGitEnv })).trim(); if (isAbsPath(d) && existsSync(d)) dir = d; } catch { dir = null; }
    if (!dir) return null;
    let lock;
    try { lock = await acquireBranchLock({ gitCommonDir: dir, branch, owner: agentId, waitMs: o.branchLockWaitMs ?? 600000, pollMs: o.branchLockPollMs ?? 15000, sleep: async (ms) => { await renew(); await sleep(ms); } }); } catch { return null; }
    if (lock.ok) return lock;
    throw Object.assign(new Error(`lane branch ${branch} is being written by another session`), { deferCode: OUTCOME_CODES.HOST_BUSY, retryInSeconds: 120, deferDetail: `another session (pid ${lock.holder?.pid ?? "?"}, ${lock.holder?.owner ?? "?"}) holds the writer lock of ${branch}; retried later` });
  }
  /**
   * #5751: one lane at a time in each declared hot area (forge.yaml recurrence.hot_areas) the paths fall in: the branch lock
   * keyed hot-area:<name>, host-local. Waits for the holder, then defers host.busy. Fail-open when the shared git dir is unknown.
   */
  async function takeHotAreas(paths) {
    const areas = areaOf(paths, recCfg.hotAreas).filter((a) => !(hotLock?.areas ?? []).includes(a));
    if (!areas.length) return;
    let dir = null;
    try { const d = String(await io.git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: wt })).trim(); if (isAbsPath(d) && existsSync(d)) dir = d; } catch { dir = null; }
    if (!dir) { T.anomalies.push(`Hot area(s) ${areas.join(", ")} not locked: the shared git dir is unknown`); return; }
    const r = await acquireHotArea({ gitCommonDir: dir, areas, owner: agentId, waitMs: o.hotAreaWaitMs ?? 600000, pollMs: o.branchLockPollMs ?? 15000, sleep: async (ms) => { await renew(); await sleep(ms); } });
    if (!r.ok) throw Object.assign(new Error(`hot area ${r.area} is held by another lane`), { deferCode: OUTCOME_CODES.HOST_BUSY, retryInSeconds: 300, deferDetail: `hot area ${r.area} admits one lane at a time; another lane (pid ${r.holder?.pid ?? "?"}, ${r.holder?.owner ?? "?"}) holds it; retried later` });
    const prev = hotLock;
    hotLock = { areas: [...(prev?.areas ?? []), ...r.areas], release: () => { r.release(); prev?.release(); } };
    ev({ event: "HOT_AREA", areas: r.areas });
    T.decisions.push(`Hot area(s) ${r.areas.join(", ")} locked for this lane (one lane at a time, this host)`);
  }
  /** #4390: the restart summary: `git diff --stat` and hunks against the lane base, and the last `forgedock check` record. */
  async function restartFacts() {
    const ex = [".", `:!${LEAN_DIR}`];
    const stat = String(await git(["diff", "--stat", `${base}...HEAD`, "--", ...ex]).catch(() => "")), diff = String(await git(["diff", `${base}...HEAD`, "--", ...ex]).catch(() => ""));
    let check = "";
    try { check = String(await io.fs.read(`${wt}/${SELF_CHECK_FILE}`)); } catch { /* none recorded */ }
    return { stat, diff, base, check };
  }
  /** #5346: bytes of the contract's deliverable files that exist in the worktree (capped at 60 files); 0 for the rest. */
  const namedFileBytes = async (c) => {
    let n = 0;
    for (const d of [...new Set((c?.deliverables ?? []).map((x) => x?.path).filter((x) => typeof x === "string" && x))].slice(0, 60)) { try { n += Buffer.byteLength(String(await io.fs.read(`${wt}/${d}`) ?? "")); } catch { /* new file */ } }
    return n;
  };
  const contextRestartNote = async (established = null) => contextRestartPrompt({ ...await restartFacts(), ceiling: laneCeiling, established });
  /**
   * #4392: the implement turn budget is spent. Checkpoint, then one fresh session of `wrapupGrant` turns either finishes
   * (its result flows on as usual) or stops with a digest; a stop or an overrun ends the non-human `budget-exceeded` reason
   * (#4505: no label, no NEEDS_HUMAN comment; the batch recovers it at the next size), needs-human only in a final budget.exceeded recovery.
   */
  async function budgetWrapup(n, opts) {
    const size = tb.size, budget = tb.budget(), used = tb.record().build, grant = wrapupGrant(budget);
    tb.markExceeded();
    ev({ event: "TURN_BUDGET_EXCEEDED", size, budget, turns: used, grant });
    await checkpoint("turn budget");
    T.decisions.push(`Implement turn budget spent (size ${size}, ${used}/${budget} turns): checkpointed; one wrap-up session of ${grant} turns to finish or stop with a digest`);
    const facts = await restartFacts();
    const wopts = { ...opts, trigger: "budget_wrapup", restartOf: opts.restartOf ?? opts.trigger ?? null, contextMax: 0, turnMax: grant };
    let r = null, overran = false;
    try { r = await builderOnce(n, implementRestart() + turnBudgetWrapupPrompt({ size, budget, used, grant, ...facts }), null, false, wopts); } catch (e) {
      if (e?.code !== "CLI_TURNS") throw e;
      overran = true;
      await killedAttempt(n, e, wopts, e.sessionAt ?? now()); // #7056
      await checkpoint("turn budget wrap-up");
    }
    const res = await readResult();
    if (!overran && res?.status !== "budget-exceeded") return r;
    ev({ event: "TURN_BUDGET_STOP", size, budget, turns: tb.record().build, overran });
    const digest = budgetDigest({ size, budget, used: tb.record().build, digest: res?.status === "budget-exceeded" ? res.digest : null, stat: facts.stat, check: facts.check });
    throw Object.assign(new Error(digest), { laneCode: OUTCOME_CODES.BUDGET_EXCEEDED });
  }
  const keepPaths = async () => ((await readContract())?.deliverables ?? []).map((d) => d?.path).filter((x) => typeof x === "string"); // #4959: deliverables are never untracked as generated files
  const readContract = async () => { try { const j = JSON.parse(await io.fs.read(`${wt}/${CONTRACT_FILE}`)); return j && typeof j === "object" ? j : null; } catch { return null; } };
  const readResult = async () => { try { const j = JSON.parse(await io.fs.read(`${wt}/${RESULT_FILE}`)); return j && typeof j === "object" ? j : null; } catch { return null; } };
  /** Containers/volumes the builder reported in result.json `resources` go into the ledger, so teardown removes them. */
  async function registerReported() {
    if (!ledger || finishing) return; // after teardown nothing new is owned
    const res = (await readResult())?.resources;
    if (!res || typeof res !== "object") return;
    for (const [key, kind] of [["containers", "container"], ["volumes", "volume"]]) {
      for (const v of Array.isArray(res[key]) ? res[key] : []) {
        if (typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(v)) ledgerDo((l) => l.register(kind, v));
      }
    }
  }

  /** Live-checks a builder block (#4124). Dependency issues are re-read, so a closed or unknown number is not a block. */
  // #6264: a dependency read retries a transient gh failure (graphql i/o timeout, error connecting to api.github.com) with backoff; only what stays unreadable ends the lane.
  const readIssue = (n) => retrying(() => ghc(["issue", "view", String(n), "-R", repo, "--json", "state,labels"]), { transient: GH_TRANSIENT_RE, attempts: 4, sleep: sleepFn, random });
  async function resolveBlock(r) {
    const b = classifyBlock(r, issue);
    if (b.kind !== "dependency") return b;
    const open = [], blockers = [];
    const lanePrs = lane ? laneMergedPrs(lane, io) : null;
    for (const d of b.issues) {
      let v;
      try { v = JSON.parse(String(await readIssue(d))); } catch (e) {
        return { kind: "unreadable", detail: `dependency #${d} named by the builder could not be read: ${String(e?.message ?? e).slice(0, 200)}` };
      }
      // #4153 / #4337: a decomposed parent, open or closed, resolves to its open sub-issues; it is satisfied once they all
      // close. Without a usable trail the parent itself is the dependency, even when closed (fail closed).
      const decomposed = isDecomposedRecord(v) && ["OPEN", "CLOSED"].includes(String(v?.state).toUpperCase());
      if (!decomposed && String(v?.state).toUpperCase() !== "OPEN") { if (String(v?.state).toUpperCase() === "CLOSED" && !closedDeps.includes(d)) closedDeps.push(d); continue; }
      const subs = decomposed ? await decomposedSubissues(d, io) : null;
      const recs = [];
      if (!subs) recs.push([d, { ...v, state: "OPEN" }]);
      else for (const n of subs) {
        try { recs.push([n, JSON.parse(String(await readIssue(n)))]); } catch (e) {
          return { kind: "unreadable", detail: `sub-issue #${n} of decomposed dependency #${d} could not be read: ${String(e?.message ?? e).slice(0, 200)}` };
        }
      }
      for (const [n, rec] of recs) {
        if (String(rec?.state).toUpperCase() !== "OPEN" || n === Number(issue) || open.includes(n)) continue;
        let full = null; // #4711: the REST record carries the body (FORGE:STATE mergedTo) and the author association
        if (lane) try { full = JSON.parse(String(await io.gh(["api", `repos/{owner}/{repo}/issues/${n}`])) || "null"); } catch { /* the PR-ancestry rule still applies */ }
        if (lane && await dependencyOnLane(n, lane, lanePrs ? await lanePrs : null, io, full)) continue; // #4686: its change is on the lane: neither open nor a needs-human blocker
        open.push(n);
        if ((rec.labels ?? []).some((l) => (l?.name ?? l) === "needs-human")) blockers.push(n);
      }
    }
    if (!open.length) return { kind: "untyped", problem: `its dependencies ${b.issues.map((n) => `#${n}`).join(", ")} are not open` };
    return { kind: "dependency", issues: open, blockers };
  }
  /** #6596: the design approval a decomposed child inherits from its parent (resolved once). */
  let parentApproval = null;
  const inheritedDesign = () => (parentApproval ??= inheritedApproval({ iss, gh: ghc, repo, cfg: designConfig, trusted: isTrustedIssueComment }));
  /** #6596: copy the parent's design approval to a filed child under design.routes and point it at the parent spec. */
  async function inheritDesign(child, sub) {
    if (!designConfig?.routes?.length) return;
    const own = (iss?.comments ?? []).filter(isTrustedIssueComment);
    const spec = own.filter((c) => /^<!-- FORGE:DESIGN_SPEC\b/.test(String(c?.body ?? "").trim()) && designSpecApproved([c])).slice(-1)[0];
    if (!spec && !designLabelApproved(iss?.labels) && !designSpecApproved(own)) return;
    const declared = sub.files ?? [];
    if (declared.length && !designFiles(declared, designConfig).length) return;
    try {
      await ghw(["issue", "edit", String(child), "-R", repo, "--add-label", designConfig.specLabel]);
      await ghw(["issue", "comment", String(child), "-R", repo, "--body", `Design approval inherited from parent #${issue}: its approved FORGE:DESIGN_SPEC covers this issue's pages${spec?.url ? ` (${spec.url})` : ` (see #${issue})`}; the \`${designConfig.specLabel}\` label was copied.`]);
    } catch { /* best effort: the gate still follows the parent link */ }
  }
  /** Files a split's sub-issues, posts FORGE:DECOMPOSED and ends the lane "decomposed" (the builder block of #4396 and the up-front decision of #6563). */
  async function fileSplit(b, s, refs) {
      await heldStop("file sub-issues"); // #6996: sub-issues of a held issue would run unheld
      if (flowLane) { const sw = flowLane.switchTo("tracker", `split into ${b.subissues.length} sub-issue(s)`); if (sw) ev(sw); } // #6724: decompose only
      const filed = [];
      try {
        for (const sub of b.subissues) {
          const lines = [`**Parent**: #${issue}`, ...sub.dependsOn.map((j) => `**Depends on**: #${filed[j]}`)];
          // #4153: the parent's milestone, so each sub-issue derives the parent's lane before any lane runs.
          const out = String(await ghw(["issue", "create", "-R", repo, "--title", sub.title, "--body", stampBody(`${sub.body.trim()}\n\n${lines.join("\n")}`, "decompose", { parent: issue }), ...(milestone ? ["--milestone", milestone] : [])]));
          const n = Number(/\/issues\/(\d+)/.exec(out)?.[1]);
          if (!Number.isSafeInteger(n)) throw new Error(`cannot parse the sub-issue number from: ${out.slice(0, 200)}`);
          filed.push(n);
          await inheritDesign(n, sub);
        }
      } catch (e) { return await finish("engine-error", `filing sub-issues failed after ${refs(filed) || "none"}: ${e?.message ?? e}`, { subissues: filed }); }
      const why = rationaleLine(b.rationale);
      T.decisions.push(`Builder block: split into ${refs(filed)} (${why})`);
      for (const e of b.serialized ?? []) T.decisions.push(`Serialised sub-issue #${filed[e.from]} behind #${filed[e.to]}: both edit ${e.files.slice(0, 5).join(", ")} (#4385)`);
      let marked = false;
      try { await post("FORGE:DECOMPOSED", `## Split into sub-issues\n${filed.map((n, i) => `- #${n} ${b.subissues[i].title}`).join("\n")}\n\nRationale: ${why}\n\n${s}`); marked = true; } catch { /* best effort */ }
      // #4337: with decomposition.close_parent, the tracker closes only once its trail and label exist: dependents then wait on the sub-issues, not on it.
      if (await label("decomposed") && marked && closeParent) {
        try {
          // #5152: the scope moved to the sub-issues, it was not dropped: `completed`, never `not planned`
          await ghw(["issue", "close", String(issue), "-R", repo, "--reason", "completed", "--comment",
            `Decomposed into ${refs(filed)}; this tracker is closed and its dependents wait on the sub-issues. A trusted \`FORGE:DECOMPOSED:REVOKED\` reopens it.`]);
          T.decisions.push(`Closed the decomposed parent (completed; scope moved to sub-issues); tracked by ${refs(filed)}`);
        } catch { /* best effort: the parent stays open, as before #4337 */ }
      }
      return await finish("decomposed", `split into ${refs(filed)}`, { code: OUTCOME_CODES.DECOMPOSED, subissues: filed, decomposition: b.rationale });
  }
  /** Ends a run whose builder stayed blocked: only a typed human reason is needs-human. */
  async function endBlocked(b, summary) {
    const s = summary ?? "(no summary)";
    const refs = (ns) => ns.map((n) => `#${n}`).join(", ");
    if (b.kind === "human" && b.why === "credentials" && o.placement?.where === "remote") {
      // #4542: the sandbox relays none of the host's capabilities; a block naming only declared ones is an environment error the host recovers.
      const caps = hostCapabilityBlock(s, o.hostCaps);
      if (caps.length) return await needsHuman(`Remote sandbox lacks host capability ${caps.join(", ")} (Builder is blocked (credentials)): ${s}\n\nThe dispatching host has it; the lane is recovered locally.`, OUTCOME_CODES.ENV_CAPABILITY_REMOTE);
    }
    if (b.kind === "human" && b.why === "credentials" && READONLY_PROD_RE.test(s) && !EXTERNAL_NEED_RE.test(s)) {
      // #5080: read-only production access with no credential/spend/account need is host work: recovered on the host, never a human ask
      T.decisions.push("Builder block: read-only production access is host work (host-task), not an owner ask");
      if (o.placement?.where !== "remote") { // on the host already: a host task (label host-task), never needs-human
        const why = `Host-task: the lane needs read-only production access (Builder is blocked (credentials)): ${s}\n\nNot a credential or an owner ask: run it on the host with its read-only prod tools.`;
        try { await post("FORGE:HOST_TASK", `## Host task\n${why}\n\n_${usageLine()}_`); } catch { /* best effort */ }
        try { await ghc(["issue", "edit", String(issue), "-R", repo, ...labelEditArgs("host-task")]); } catch { /* best effort */ }
        return await finish("host-task", why, { code: OUTCOME_CODES.ENV_CAPABILITY_REMOTE }, OUTCOME_CODES.ENV_CAPABILITY_REMOTE);
      }
      return await needsHuman(`Host-task: the lane needs read-only production access, which the dispatching host has (Builder is blocked (credentials)): ${s}\n\nNot a credential: the lane is recovered on the host.`, OUTCOME_CODES.ENV_CAPABILITY_REMOTE);
    }
    if (b.kind === "human" && b.why === "credentials" && o.placement?.where === "remote" && missingToolBlock(s)) {
      // #4685: a tool the sandbox lacks (docker, promtool, a Python module) is an environment gap the host recovers, never a credential.
      return await needsHuman(`Remote sandbox lacks a validate tool (Builder is blocked (credentials)): ${s}\n\nNot a credential: the lane is recovered where the tool exists.`, OUTCOME_CODES.ENV_TOOL_MISSING);
    }
    if (b.kind === "human" && baseMergeOnlyBlock(b.why, s)) { // #6137: merging the base into the lane's own branch is the engine's base-sync, never a human gate
      T.decisions.push(`Builder block (${b.why}) reclassified to base-sync: it only asks for a merge of the base into the lane branch`);
      return await needsHuman(`Base merge, not a human decision (Builder reported blocked (${b.why})): ${s}\n\nMerging ${base} into the lane's own branch is the engine's base-sync: the lane is recovered with the base merged.`, OUTCOME_CODES.BASE_CONFLICT);
    }
    if (b.kind === "human") { // #6106: a missing tool/interpreter/recipe/package/sandbox capability is an env gap that recovers, whatever reason the builder typed; genuine human reasons stay human
      const envCode = envGapBlockCode(b.why, s);
      if (envCode) { T.decisions.push(`Builder block (${b.why}) reclassified to ${envCode}: it names an environment gap, not a human decision`); return await needsHuman(`Environment gap, not a human decision (Builder reported blocked (${b.why})): ${s}\n\nThe lane is recovered where the tool, interpreter or capability exists.`, envCode); }
    }
    if (b.kind === "human") {
      // #4730: the agent-doable remainder is re-queued as its own lane; only the owner step keeps needs-human.
      let note = "";
      if (b.remainder?.length) {
        try {
          const filed = await fileRemainder({ repo, io: { gh: ghc, create: ghw }, issue, items: b.remainder, milestone });
          T.decisions.push(`Builder block: remainder re-queued as ${refs(filed)}; #${issue} keeps only the owner step`);
          note = `The agent-doable remainder was re-queued as ${refs(filed)}; this issue keeps only the owner step.`;
        } catch (e) { return await finish("engine-error", `filing the remainder issues failed: ${e?.message ?? e}`); }
      }
      return await needsHuman(`Builder is blocked (${b.why}): ${s}`, OUTCOME_CODES.BUILDER_BLOCKED, { ask: s, note });
    }
    if (b.kind === "unreadable") return await finish("dependency-unreadable", b.detail);
    if (b.kind === "dependency") {
      const blocked = b.blockers.length > 0;
      const detail = blocked
        ? `blocked by ${refs(b.blockers)} (needs-human); depends on ${refs(b.issues)}. ${s}`
        : `depends on ${refs(b.issues)} which is still open; requeue behind it. ${s}`;
      T.decisions.push(`Builder block: dependency on ${refs(b.issues)}${blocked ? ` (needs-human: ${refs(b.blockers)})` : ""}`);
      try { await post("FORGE:DEPENDENCY", `## ${blocked ? "Blocked by" : "Waiting on"} ${refs(blocked ? b.blockers : b.issues)}\n${detail}\n\n_${usageLine()}_`); } catch { /* best effort */ }
      return blocked
        ? await finish("dependency-blocked", detail, { code: OUTCOME_CODES.DEPENDENCY_BLOCKED, dependencies: b.issues, blockers: b.blockers }, OUTCOME_CODES.DEPENDENCY_BLOCKED)
        : await finish("dependency-open", detail, { code: OUTCOME_CODES.DEPENDENCY_OPEN, dependencies: b.issues, ...(typeof b.line === "string" && b.line.trim() ? { depLine: b.line.trim() } : {}) }, OUTCOME_CODES.DEPENDENCY_OPEN); // #6568: the tracker requirement line keys the runtime edge
    }
    if (b.kind === "design-invalidated") { // #5342: one amendment issue, siblings held behind it, decision superseded
      const epic = epicOf(b, iss?.body);
      if (!epic) return await needsHuman(`Builder reported a design-invalidated block but no epic: set "epic" or a **Parent** line (${b.decision}): ${s}`, OUTCOME_CODES.BUILDER_BLOCK_UNTYPED);
      let f;
      try { f = await fileAmendment({ gh: ghc, create: ghw, repo, issue, inv: b, epic, milestone }); } catch (e) { return await finish("engine-error", `filing the spike amendment failed: ${e?.message ?? e}`); }
      T.decisions.push(`Builder block: design invalidated (${b.decision}); amendment #${f.amendment} ${f.created ? "filed" : "joined"}, held ${refs(f.held)}`);
      try { await post(REPLAN_MARKER, `## Design invalidated\n${b.decision}\n\nWhy: ${b.why}\n\nAmendment: #${f.amendment}; held until it merges: ${refs(f.held)}.\n\n${s}`); } catch { /* best effort */ }
      if (b.paths.length) try { await recordDecisions([{ choice: `${b.decision} no longer holds; replaced by the amendment`, why: b.why, anchors: b.paths, ...(b.supersedes ? { supersedes: b.supersedes } : {}) }], { issue: f.amendment, repo, post }); } catch { /* the register is best effort */ }
      return await finish("dependency-open", `design invalidated; waiting on amendment #${f.amendment}`, { code: OUTCOME_CODES.DESIGN_INVALIDATED, dependencies: [f.amendment], amendment: f.amendment, epic }, OUTCOME_CODES.DESIGN_INVALIDATED);
    }
    if (b.kind === "split") return await fileSplit(b, s, refs);
    if (isTestPolicyConflict(`${b.problem ?? ""} ${s}`)) { // #6953: an untyped block that names a test-path/lane-checks clash is the same mechanical recovery
      T.decisions.push(`Untyped builder block reclassified to ${OUTCOME_CODES.CONTRACT_POLICY_CONFLICT}: frozen test paths conflict with the repo test-naming policy`);
      return await needsHuman(`Test-path policy conflict, not a human decision (Builder blocked without a valid typed reason): ${s}\n\nRename the test files to behaviour-named paths, keep the assertions.`, OUTCOME_CODES.CONTRACT_POLICY_CONFLICT);
    }
    return await needsHuman(`Builder is blocked without a valid typed reason after one correction (${b.problem}): ${s}`, OUTCOME_CODES.BUILDER_BLOCK_UNTYPED);
  }

  // ---- host admission (#4105): before the lease, the worktree or any GitHub call ----
  if (io.host && o.admission?.enabled !== false) {
    const a = await checkAdmission({ cfg: o.admission, host: io.host });
    if (!a.ok) return { terminalReason: "deferred", code: OUTCOME_CODES.HOST_BUSY, detail: a.detail, retryInSeconds: ADMISSION_RETRY_SECONDS };
    try { io.host.recordAdmission?.(); } catch { /* the ramp stamp is best effort (#5845) */ }
  }
  // ---- lane (#4125): worked out from the issue before any lease, comment or worktree; fail closed ----
  {
    const laneIo = { ...io, gh: (a, opts) => refreshAuthOnce(() => io.gh(a, opts), { refresh: io.refreshAuth ?? runRefreshScript, state: authState }) }; // #4662
    const r = await resolveLane({ issue, repo, io: laneIo, cwd, branches, requested: requestedLane, override: laneOverride });
    if (!r.ok && GH_AUTH_RE.test(r.detail ?? "")) return { terminalReason: "deferred", code: OUTCOME_CODES.GH_AUTH, detail: r.detail, retryInSeconds: GH_AUTH_RETRY_SECONDS }; // #4662: a dead token is not a lane problem
    if (!r.ok && r.transient) return { terminalReason: "deferred", code: OUTCOME_CODES.LANE_UNRESOLVED, detail: r.detail, retryInSeconds: GH_AUTH_RETRY_SECONDS }; // #5846: a failed lookup is not a lane refusal; the orchestrator requeues it
    if (!r.ok) return { terminalReason: "lane-refused", code: r.code, detail: r.detail };
    lane = r.lane; base = `origin/${lane}`; defaults = r.defaults; milestone = r.milestone ?? null;
    if (r.overridden) T.decisions.push(`Lane override: ${lane} instead of the resolved ${r.expected}`);
    if (o.placement?.where) T.decisions.push(`Placement: ${o.placement.where}${o.placement.reason ? ` (${o.placement.reason})` : ""}`);
  }
  /** Last guard before a PR is created or merged: the default branch is never a lane. */
  const laneGuard = (target, what) => {
    if (isDefaultLane(target, defaults)) throw Object.assign(new Error(`refusing to ${what} into the default branch ${target}`), { laneCode: OUTCOME_CODES.LANE_DEFAULT_BRANCH });
  };
  if (stackedOn) { // #5832: the build base is the dependency's lane head; an unreachable branch falls back to a normal lane (the Depends-on refusal then applies)
    let ok = false;
    try { await io.git(["fetch", "origin", stackedOn.branch], { cwd }); ok = Boolean(String(await io.git(["rev-parse", "--verify", "--quiet", `origin/${stackedOn.branch}`], { cwd })).trim()); } catch { ok = false; }
    if (ok) { base = `origin/${stackedOn.branch}`; T.decisions.push(`Stacked lane: building on #${stackedOn.dependency}'s head ${stackedOn.sha.slice(0, 12)} (${stackedOn.branch}); the PR targets that branch`); ev({ event: "STACK_BUILD_BASE", dependency: stackedOn.dependency, branch: stackedOn.branch, sha: stackedOn.sha }); }
    else { T.decisions.push(`Stacked lane: ${stackedOn.branch} is not reachable; building as a normal lane`); stackedOn = null; }
  }
  // ---- admission: Depends-on refusal, then lease ----
  {
    let dep = null;
    for (let i = 0; i < 4; i++) { // #6264: the admission read retries a transient gh failure with backoff before the lane ends unreadable
      try { dep = await openDependency(issue, io, { lane }); } catch (e) { dep = { unreadable: true, detail: `issue ${issue} **Depends on** check failed: ${e?.message || e}` }; }
      if (!dep?.unreadable || !GH_TRANSIENT_RE.test(String(dep.detail ?? "")) || i === 3) break;
      await sleepFn(1000 * 2 ** i + Math.floor(random() * 250));
    }
    if (dep?.unreadable) return { terminalReason: "dependency-unreadable", code: OUTCOME_CODES.DEPENDENCY_UNREADABLE, detail: dep.detail };
    if (dep?.satisfied?.length) { // #4686: open on GitHub, but its PR is already on this lane
      const names = dep.satisfied.map((x) => `#${x.issue} (PR #${x.pr}, merge commit ${x.sha.slice(0, 12)} on origin/${lane})`).join(", ");
      T.decisions.push(`Dependency satisfied by lane merge: ${names}`);
      try { await post("FORGE:DEPENDENCY", `## Dependency satisfied\n${names} merged into ${lane}; the issue stays open until promotion, so the **Depends on** edge is met.`); } catch { /* best effort */ }
    }
    if (dep?.open?.length && stackedOn && dep.open.every((n) => n === stackedOn.dependency)) { // #5832: only the stacked dependency is open; the merge guard holds the PR
      T.decisions.push(`Stacked lane: dependency #${stackedOn.dependency} still open; the merge waits for it`);
    } else if (dep?.open?.length && planOnly) { // #5831: a plan lane runs while its in-batch dependency is open
      T.decisions.push(`Plan lane: dependency ${dep.open.map((n) => `#${n}`).join(", ")} still open; planning only`);
    } else if (dep?.open?.length) {
      return { terminalReason: "dependency-open", code: OUTCOME_CODES.DEPENDENCY_OPEN, dependencies: dep.open,
        detail: `issue ${issue} **Depends on** ${dep.open.map((n) => `#${n}`).join(", ")} which is still open; re-run once it is closed` };
    }
  }
  if (io.projector) {
    let st = null;
    try { st = await io.projector.readState(issue); } catch { /* unreadable: proceed */ }
    if (st?.lease && st.lease.until > now() && st.lease.by !== agentId && gone(st.lease)) {
      ev({ event: "LEASE_TAKEOVER", from: st.lease.by, host: st.lease.host ?? null, pid: st.lease.pid ?? null });
      onProgress({ event: "lease_takeover", detail: `taking over the lease of dead holder ${st.lease.by} (pid ${st.lease.pid ?? "?"} gone)` });
    } else if (st?.lease && st.lease.until > now() && st.lease.by !== agentId) {
      return { terminalReason: "deferred", code: "lease-held", detail: `issue ${issue} leased by ${st.lease.by} until ${new Date(st.lease.until).toISOString()}`, branch, worktree: wt };
    }
    leaseState = { ...(st ?? { v: 1, run: `core_${issue}`, issue, lane, committed: [], phase: null, branch: null, pr: null, terminalReason: null }), terminal: false,
      ...(o.placement ? { placement: o.placement } : {}), ...(stackedOn ? { stackedOn } : {}) }; // #4256 (#5832: stackedOn in the lane's FORGE:STATE): the latest placement replaces an earlier run's
    try { await writeLease(leaseObj()); } catch { /* best effort */ }
    try { // #4920: read it back; a lane that wrote at the same moment and won leaves its id here, so this one defers
      const back = await io.projector.readState(issue);
      if (back?.lease && back.lease.until > now() && back.lease.by !== agentId && back.lease.by !== st?.lease?.by) { // a holder this lane just took over (dead) is not a racer
        return { terminalReason: "deferred", code: "lease-held", detail: `issue ${issue} leased by ${back.lease.by} until ${new Date(back.lease.until).toISOString()}`, branch, worktree: wt };
      }
    } catch { /* unreadable: proceed */ }
    leaseTimer = setInterval(() => { writeLease(leaseObj()).catch(() => {}); }, o.leaseRenewMs ?? 120000);
    leaseTimer.unref?.();
  }

  if (io.ledger) {
    try { ledger = io.ledger({ batch: o.batchId ?? "adhoc", lane: `lean-${issue}`, owner: agentId, issue, repo, host: myHost }); } catch { ledger = null; }
  }
  // A signal (engine-cli SIGTERM/SIGINT) runs the same teardown and lease release as any other exit.
  o.onTeardown?.((signal) => finish("deferred", `interrupted by ${signal}`, { code: OUTCOME_CODES.RUN_INTERRUPTED }, OUTCOME_CODES.RUN_INTERRUPTED));
  if (io.runTmp) {
    try { await io.runTmp.prune?.(); } catch { /* best effort */ }
    const planned = io.runTmp.path?.(runId);
    if (planned) ledgerDo((l) => l.register("tmp", planned));
    try { runTmp = await io.runTmp.make(issue, runId); } catch { runTmp = null; }
    if (runTmp && runTmp !== planned) ledgerDo((l) => l.register("tmp", runTmp));
  }
  ghCache = io.ghCache?.(runTmp) ?? null;
  ev({ event: "RUN_START", run: `core_${issue}_${t0}`, issue, lane, path: "core", version: ENGINE_VERSION, forge_version: ENGINE_VERSION, repo });
  await emit({ event: "RUN_START", run: `core_${issue}_${t0}`, lane, path: "core" }); // #4630: lifecycle event stream
  try {
    iss = JSON.parse(await ghc(["issue", "view", String(issue), "-R", repo, "--json", "number,title,body,state,comments,labels,updatedAt,createdAt,milestone,author"]));
    if (issueCaps) { issueCap = makeIssueCap({ cfg: issueCaps, gh: ghw, repo, issue, trusted: isTrustedIssueComment }); issueCap.seed(iss.comments); if (recover) lastBlocker = recover.code; } // #7033
    ev(buildInputSnapshot(iss)); // #6420: the lane input, engine markup stripped, from this same read
    if (flowMode !== "off") { // #6722: shadow classification, logged and used for nothing else; fail open
      try {
        const { classifyFlowType } = await import("../flow/classify.mjs");
        const c = await classifyFlowType({ issue: iss, labels: iss.labels, runner: io.runner, cwd });
        ev({ event: "FLOW_CLASSIFIED", issue, type: c.type, confidence: c.confidence, source: c.source, mode: flowMode });
        if (flowMode === "ab") { // #6724: the live arm: assignment (propensity logged) and FLOW_SELECTED; a killed type stays on the fixed pipeline
          const { makeFlowLane } = await import("../flow/ab.mjs"), st = (flowLane = makeFlowLane({ issue, mode: flowMode, type: c.type, killed: o.flowKilled ?? [] })).start();
          if (st.decision) { decisionLog.push(st.decision); ev(st.decision); await emit(st.decision); }
          ev(st.selected);
        }
      } catch { /* classification never blocks a lane */ }
    }
  } catch (e) {
    if (e?.deferCode) return finish("deferred", e.deferDetail ?? String(e.message), { code: e.deferCode, ...(e.retryInSeconds ? { retryInSeconds: e.retryInSeconds } : {}), ...(e.backendId ? { backendId: e.backendId } : {}), ...(e.cliResult != null ? { cliResult: e.cliResult } : {}), ...(typeof e.cliIsError === "boolean" ? { cliIsError: e.cliIsError } : {}), ...(e.account ? { account: e.account } : {}) }, e.deferCode); // #4662; #5168 backendId
    return finish("engine-error", `cannot read issue: ${e.message}`);
  }
  const priorState = stateOf(iss.body); // #4400: the last run's end (the lease write keeps its terminal fields), read before this run ends
  if (String(iss.state).toUpperCase() === "CLOSED") {
    // #4337: a closed decomposed tracker is not "already done": its dependents wait on its sub-issues (the batch re-points
    // them). A trusted revocation reopens it and the run continues. An unreadable trail lists none (fail closed).
    if (!isDecomposedRecord(iss)) return finish("invalid", "issue already closed");
    if (await reopenRevokedDecomposition(issue, io)) iss.state = "OPEN";
    else return finish("decomposed", "closed decomposed tracker; dependents wait on its sub-issues", { code: OUTCOME_CODES.DECOMPOSED, subissues: (await decomposedSubissues(issue, io)) ?? [] });
  }

  try {
    // ---- 1. claim ----
    // #5890: a missing or non-git repo cwd ends the lane deferred (sandbox.repo_missing), before any lane git call
    if (io.fs?.exists) {
      let why = null;
      if (!(await io.fs.exists(cwd))) why = `repo directory ${cwd} does not exist`;
      else { try { await io.git(["rev-parse", "--git-dir"], { cwd }); } catch (e) { if (isSpawnError(e) || /not a git repository/i.test(String(e?.stderr ?? e?.message ?? ""))) why = `${cwd} is not a usable git repository`; } }
      if (why) throw Object.assign(new Error(why), { deferCode: OUTCOME_CODES.SANDBOX_REPO_MISSING, deferDetail: `${why}; the lane is requeued`, retryInSeconds: 120 });
    }
    // #5435: the lane fetch is independent of the claim's GitHub writes; start it now and await it before the resume probe.
    const fetchP = step("fetch", async () => { try { await io.git(["fetch", "origin", lane], { cwd }); } catch { /* offline: use the local ref */ } });
    await step("claim", async () => {
    await label("investigating");
    // #5592: a live lane is not parked: needs-human, needs-human:*, parked:* and remediation-queue from an earlier run come off (a later park puts them back)
    await clearPipelineLabels({ gh: ghc, repo, issue, labels: iss.labels, onFail: (n, e) => T.anomalies.push(`pipeline labels not cleared${n.length ? `: ${n.join(", ")}` : ""} (${String(e?.message ?? e).slice(0, 120)})`) });
    await post("FORGE:STARTED", `Started work on #${issue} (base \`${lane}\`).`);
    if (recover) {
      // #4267: the batch decided to recover this issue itself; the label goes so the issue is live again.
      try { await ghc(["issue", "edit", String(issue), "-R", repo, "--remove-label", "needs-human"]); } catch { /* best effort */ }
      recoverUnlabelled = true;
      try {
        await post("FORGE:DECISION", `## Decision: recovery pass for \`${recover.code}\` (attempt ${recover.attempt})\n**What**: removed \`needs-human\` and resumed the open PR / branch on \`${lane}\` (${(RECOVER_HOW[recover.code] ?? "rerun").split(".")[0]}).\n**Why**: \`${recover.code}\` is a mechanical outcome an agent can fix without operator input.\n**Alternative**: leave the issue \`needs-human\` and skip its dependents until the operator relaunches it.`);
      } catch { /* best effort */ }
      T.decisions.push(`Recovery pass for ${recover.code} (attempt ${recover.attempt}): needs-human removed, PR resumed`);
      ev({ event: "RECOVERY_START", code: recover.code, attempt: recover.attempt });
    }
    });

    // ---- 2. worktree (resume an open PR / remote branch) ----
    await fetchP;
    let resumed = null, fromSalvage = false;
    // #5469: adopt: the open PR to the lane base that references this issue and was not made by the pipeline; its head branch is the lane branch
    let adoptPr = null;
    if (o.adopt) {
      await step("adopt_probe", async () => { try {
        const prs = JSON.parse(String(await ghc(["pr", "list", "-R", repo, "--state", "open", "--base", lane, "--json", "number,headRefName,body,closingIssuesReferences"])) || "[]");
        adoptPr = prs.find((x) => x.headRefName !== branch && ((x.closingIssuesReferences ?? []).some((r) => r.number === issue) || new RegExp(`#${issue}(?!\\d)`).test(x.body ?? ""))) ?? null;
      } catch { adoptPr = null; } });
      if (!adoptPr) return await needsHuman(`--adopt: no open PR to \`${lane}\` references #${issue} from a branch other than ${branch}; nothing to adopt.`, OUTCOME_CODES.LANE_MISMATCH);
      branch = adoptPr.headRefName;
      T.decisions.push(`Adopting PR #${adoptPr.number} (${branch}): review, base-sync and merge without a rebuild`);
    }
    await step("resume_probe", async () => { try {
      const [prsRaw, remoteRaw] = await Promise.all([ // #5435: independent network reads, in parallel
        ghc(["pr", "list", "-R", repo, "--head", branch, "--state", "open", "--json", "number,headRefOid,baseRefName"]),
        io.git(["ls-remote", "--heads", "origin", branch], { cwd })]);
      const prs = JSON.parse(String(prsRaw) || "[]");
      const remote = String(remoteRaw).trim();
      if (prs.length || remote) resumed = { pr: prs[0]?.number ?? null, base: prs[0]?.baseRefName ?? null };
      const salv = (await pickSalvage({ io, cwd, issue, branch, hasBranch: Boolean(remote) }).catch((e) => { ev({ event: "SALVAGE_PICK_FAILED", error: String(e?.message ?? e).slice(0, 200) }); return null; }))?.ref; // release #5068 delta SPEC-2: never silent // #4958, #5063: the newest salvage ref that is not behind the lane branch
      if (salv) { await io.git(["fetch", "origin", `${salv}:refs/remotes/origin/${branch}`], { cwd }); resumed = { pr: prs[0]?.number ?? null, base: prs[0]?.baseRefName ?? null }; fromSalvage = true; ev({ event: "RESUME_FROM_SALVAGE", ref: salv }); }
    } catch { /* no resume info: start fresh */ } });
    // An open PR on another base (a hand-retargeted PR, or one opened before lane resolution) is never merged (#4125).
    // #4593: a shipped milestone lane (fully merged into staging) cannot take new work; follow the open PR's live base.
    if (resumed?.base && resumed.base !== lane && !isDefaultLane(resumed.base, defaults)) {
      const staging = branches.staging || DEFAULT_STAGING_BRANCH;
      let baseOnOrigin = false;
      try { baseOnOrigin = !!String(await io.git(["ls-remote", "--heads", "origin", `refs/heads/${resumed.base}`], { cwd })).trim(); } catch { /* fail closed */ }
      if (baseOnOrigin && await isShippedLane({ lane, staging, io, cwd }) && !(await isShippedLane({ lane: resumed.base, staging, io, cwd }))) {
        T.decisions.push(`Lane ${lane} has shipped (merged into ${staging}); following open PR #${resumed.pr} base ${resumed.base}`);
        ev({ event: "LANE_FOLLOWED_PR_BASE", from: lane, to: resumed.base, pr: resumed.pr });
        lane = resumed.base; base = `origin/${lane}`;
      }
    }
    if (resumed?.base && resumed.base !== lane) {
      return await needsHuman(`Open PR #${resumed.pr} targets \`${resumed.base}\`, but #${issue}'s lane is \`${lane}\`; retarget or close it before rerunning.`,
        isDefaultLane(resumed.base, defaults) ? OUTCOME_CODES.LANE_DEFAULT_BRANCH : OUTCOME_CODES.LANE_MISMATCH);
    }
    if (!resumed && !recover) { // #5250: every acceptance item needs live production measurement or a real-browser capture: host work, not a code lane
      const hw = intakeHostWork(iss.body);
      if (hw.host) {
        T.decisions.push("Intake: every acceptance criterion needs live production measurement or a real-browser capture (host-task), no code lane");
        const why = `Host-task: every acceptance criterion needs live production measurement or a real-browser capture:\n${hw.items.map((t) => `- ${t}`).join("\n")}\n\nNot a code lane: run it on the host with its read-only prod tools and real browser.`;
        try { await post("FORGE:HOST_TASK", `## Host task\n${why}\n\n_${usageLine()}_`); } catch { /* best effort */ }
        try { await ghc(["issue", "edit", String(issue), "-R", repo, ...labelEditArgs("host-task")]); } catch { /* best effort */ }
        return await finish("host-task", why, { code: OUTCOME_CODES.ENV_CAPABILITY_REMOTE }, OUTCOME_CODES.ENV_CAPABILITY_REMOTE);
      }
    }
    // #4162: a run that died can leave its runner writing into this worktree, and uncommitted work in it. Stop the
    // processes and save the work before the worktree is removed; the lease above makes this run the only one doing so.
    await step("salvage_cleanup", async () => {
    await stopWorktreeProcs();
    // #5825: a leftover folder that is not this repo's worktree (no .git link, or git resolves it to another toplevel) is
    // never salvaged with git (that would stage the checkout around it) and never reused: it is moved aside first.
    if (io.confine?.verify && io.fs?.exists && (await io.fs.exists(wt))) {
      const v = await io.confine.verify({ wt, cwd });
      if (v?.ok === false) await quarantine(v.why, v.evidence);
    }
    salvagedRef = await salvage("an earlier run");
    try { await io.git(["worktree", "remove", "--force", wt], { cwd }); } catch { /* none */ }
    try { await io.git(["worktree", "prune"], { cwd }); } catch { /* best effort */ }
    });
    // Concurrent lanes in one repo race on .git/config.lock / index.lock during `worktree add`; retry with jitter.
    // A leftover dir that git no longer lists as a worktree blocks `worktree add`. Remove ONLY this issue's lean dir under the lean root.
    const wtRoot = o.worktreeRoot ?? join(cwd, ".claude", "worktrees");
    const leftoverDir = async () => {
      if (!io.fs.exists || !io.fs.rmdir || dirname(wt) !== wtRoot || basename(wt) !== `lean-${issue}`) return false;
      if (!(await io.fs.exists(wt))) return false;
      // #5825: git prints `C:/...` on Windows; an exact string match never saw the lane listed and deleted a registered worktree's files
      const listed = listedWorktree(await io.git(["worktree", "list", "--porcelain"], { cwd }).catch(() => ""), wt);
      if (listed) return false;
      try { await io.fs.rmdir(wt); } catch (e) { ev({ event: "WORKTREE_LEFTOVER_REMOVE_FAILED", path: wt, error: String(e?.message ?? e).slice(0, 200) }); }
      if (await io.fs.exists(wt)) { await quarantine("an unregistered leftover folder could not be removed"); return true; } // a partial delete (locked file) is never reused
      ev({ event: "WORKTREE_LEFTOVER_REMOVED", path: wt });
      return true;
    };
    await leftoverDir();
    const LOCK_RE = /could not lock|cannot lock ref|\.lock'?: File exists|Unable to create .*\.lock|index\.lock|packed-refs\.lock/i;
    // #4221: tracked blobs >= sparseMaxKb stay out of the checkout (lockfiles/manifests always in); falls back to a full checkout.
    const sparseMaxKb = Number.isFinite(o.sparseMaxKb) && o.sparseMaxKb >= 0 ? o.sparseMaxKb : DEFAULT_SPARSE_MAX_KB;
    // #5435: attribute the cold add to its git calls: the sparse plan (ls-tree), the add + checkout (which runs any post-checkout hook), the sparse checkout
    const GIT_STEP = { "ls-tree": "sparse_plan", worktree: "git_worktree_add", "sparse-checkout": "sparse_checkout", "read-tree": "sparse_checkout" };
    // #5435 (R2): the lane's own checkout never needs the repo's post-checkout hook (husky/lfs installs); it is skipped for these calls only.
    const timedGit = async (args, opts) => {
      const name = GIT_STEP[args[0]], s0 = now();
      try { return await io.git(args, name && args[0] !== "ls-tree" ? { ...opts, env: { ...opts?.env, ...NO_HOOKS } } : opts); } finally { if (name) { const ms = Math.max(0, now() - s0); phaseLedger.addStep("sandbox_start", name, ms); ev({ event: "SANDBOX_STEP", step: name, ms }); } }
    };
    const addWorktree = async (args, ref) => {
      let cleaned = false, detached = false;
      for (let i = 0; ; i++) {
        try { return await addLaneWorktree(timedGit, io.fs?.write, { cwd, wt, addArgs: args, ref, maxBlobBytes: sparseMaxKb * 1024 }); } catch (e) {
          const msg = String(e?.stderr ?? e?.message ?? e);
          if (!cleaned && /already exists/i.test(msg) && (await leftoverDir())) { cleaned = true; continue; }
          // #6765: the branch is checked out in another (old) worktree: reuse is impossible, so detach at the branch tip (the lane's own push keeps the branch name)
          if (!detached && /already (?:used by|checked out at)/i.test(msg) && args.includes("add") && !args.includes("--detach")) {
            detached = true; detachedLane = true; ev({ event: "WORKTREE_BRANCH_IN_USE_DETACHED", branch });
            return await addLaneWorktree(timedGit, io.fs?.write, { cwd, wt, addArgs: ["worktree", "add", "--detach", wt, ref], ref, maxBlobBytes: sparseMaxKb * 1024 });
          }
          if (i >= 4 || !LOCK_RE.test(msg)) throw e;
          await sleep(500 * (i + 1) + Math.floor(random() * 500));
        }
      }
    };
    if (resumed && !fromSalvage) { try { await io.git(["fetch", "origin", branch], { cwd }); } catch { /* remote branch may not exist (PR-less resume) */ } }
    // #4786: an open-PR-less remote branch whose only changes vs the base are tool state (.forge-lean/ scratch) holds no work: plan fresh, never resume its stale contract.
    const toolOnly = async (ref) => { const n = String(await io.git(["diff", "--name-only", `${base}...${ref}`], { cwd })).split("\n").map((x) => x.trim()).filter(Boolean); return n.every((f) => isToolState(f)); };
    let scratchOnly = false;
    if (resumed && !resumed.pr) { try { scratchOnly = await toolOnly(`origin/${branch}`); } catch { /* unreadable: resume as before */ } }
    // #4118: a local lane branch with commits not yet pushed (e.g. a reviewed commit whose push failed) must never be reset.
    // Reuse it when it is ahead of the base and contains everything the remote branch has.
    let keepLocal = false;
    try {
      const ahead = Number(String(await io.git(["rev-list", "--count", `${base}..refs/heads/${branch}`], { cwd })).trim());
      if (ahead > 0 && !(await toolOnly(`refs/heads/${branch}`).catch(() => false))) { // #4786: a scratch-only local branch is not reused
        let containsRemote = true;
        if (resumed) { try { await io.git(["merge-base", "--is-ancestor", `origin/${branch}`, `refs/heads/${branch}`], { cwd }); } catch { containsRemote = false; } }
        keepLocal = containsRemote;
      }
    } catch { /* no local branch */ }
    ledgerDo((l) => { l.register("branch", branch); l.register("worktree", wt); });
    let wtInfo = null;
    if (keepLocal) {
      wtInfo = await addWorktree(["worktree", "add", wt, branch], `refs/heads/${branch}`);
      resumed = resumed ?? { pr: null, local: true };
      ev({ event: "LOCAL_BRANCH_REUSED", branch });
    } else if (resumed) {
      wtInfo = await addWorktree(["worktree", "add", "-B", branch, wt, `origin/${branch}`], `origin/${branch}`);
      if (scratchOnly) { // from origin/<branch> so the later plain push stays fast-forward; the scratch goes out in a normal commit
        await assertConfined("lane start"); // #5825: before the first write into the new worktree
        await git(["rm", "-r", "-f", "-q", "--ignore-unmatch", "--", LEAN_DIR]).catch(() => {});
        if (String(await git(["diff", "--cached", "--name-only"]).catch(() => "")).trim()) await git(["commit", "--no-verify", "-m", "chore(forge): drop stale .forge-lean scratch from the lane branch"]).catch(() => {});
        resumed = null;
        ev({ event: "SCRATCH_BRANCH_DROPPED", branch });
        T.decisions.push(`Lane branch ${branch} held only ${LEAN_DIR}/ scratch: its stale checkpoint was dropped and the issue is planned fresh`);
      }
    } else {
      const warmN = warmTreeCount(o.warmTrees);
      const wtRootDir = o.worktreeRoot ?? join(cwd, ".claude", "worktrees");
      if (warmN) { // #5435: a pooled tree is claimed and its HEAD verified against the base sha; any failure is the cold add below
        wtInfo = await step("warm_claim", () => claimWarm({ git: io.git, cwd, root: wtRootDir, wt, branch, base, n: warmN }).catch(() => null));
        if (wtInfo) ev({ event: "WARM_TREE_CLAIMED", sha: wtInfo.sha });
      }
      if (!wtInfo) wtInfo = await step("worktree_add", () => addWorktree(["worktree", "add", "-B", branch, wt, base], base));
      if (warmN) refillWarm({ git: io.git, cwd, root: wtRootDir, ref: base, n: warmN, maxBlobBytes: sparseMaxKb * 1024, write: io.fs?.write }).catch(() => {});
    }
    await assertConfined("lane start"); // #5825: the new worktree is registered, its toplevel is the lane folder, its git dir the repo's
    wtCreated = true;
    if (fromSalvage) await dropSalvageTracking({ git, branch }); // #5047: the salvaged commits are unpublished: the sign-off range must include them
    if (wtInfo?.sparse) {
      sparse = { excluded: wtInfo.excluded, maxKb: sparseMaxKb };
      ev({ event: "WORKTREE_SPARSE", excluded: wtInfo.excluded, excluded_bytes: wtInfo.bytes, max_kb: sparseMaxKb });
      T.decisions.push(`Sparse worktree: ${wtInfo.excluded} tracked file(s) >= ${sparseMaxKb} KB (${Math.round(wtInfo.bytes / 1048576)} MB) left out of the checkout`);
    } else if (wtInfo?.fallback) {
      ev({ event: "WORKTREE_SPARSE_FALLBACK", reason: wtInfo.fallback });
      T.anomalies.push(`Sparse checkout failed, full checkout used: ${wtInfo.fallback}`);
    }
    await step("scratch_setup", async () => { // #5435: timed with the other startup steps
    const excl = String(await git(["rev-parse", "--git-path", "info/exclude"])).trim();
    await io.fs.append(isAbsPath(excl) ? excl : `${wt}/${excl}`, `\n${LEAN_DIR}/\n`);
    await installSignoffHook();
    if (!resumed && await clearLaneScratch({ git, fs: io.fs, cwd: wt })) ev({ event: "LANE_SCRATCH_CLEARED" }); // #4880: never read a previous lane's scratch
    });
    // ---- 2a. lane profile (#4395): the repo's lane instruction file replaces CLAUDE.md; a bad one falls back with an anomaly ----
    const lanePath = typeof o.laneInstructions === "string" ? o.laneInstructions.trim() : "";
    if (laneProfile.name !== "full" && lanePath) {
      let why = null, text = "";
      if (isAbsPath(lanePath) || lanePath.split(/[\\/]/).includes("..")) why = "not a repo-relative path";
      else { try { text = String(await io.fs.read(`${wt}/${lanePath}`) ?? "").trim(); } catch { why = "not readable in the lane worktree"; } }
      if (!why && !text) why = "empty";
      if (!why && Buffer.byteLength(text, "utf8") > LANE_INSTRUCTIONS_MAX_BYTES) why = `over ${LANE_INSTRUCTIONS_MAX_BYTES} bytes`;
      if (why) T.anomalies.push(`forge.yaml engine.lane_instructions \`${lanePath.slice(0, 200)}\` ${why}; lanes keep CLAUDE.md (auto-memory off)`);
      else laneProfile = { name: "lane", text };
    }
    T.decisions.push(laneProfile.name === "lane" ? `Lane profile: ${lanePath} (${Buffer.byteLength(laneProfile.text, "utf8")} bytes) instead of CLAUDE.md, auto-memory off`
      : laneProfile.name === "full" ? "Lane profile: full session (FORGEDOCK_FULL_SESSION=1)" : "Lane profile: auto-memory off, CLAUDE.md loaded");
    // ---- 2b. toolchain pins + env.setup (#4163): before the builder; zero LLM. No pins and no setup changes nothing ----
    try {
      const tc = await step("toolchain", () => (io.prepareToolchain ?? prepareToolchain)({ dir: wt, override: toolchainOverride, read: io.fs.read,
        binDir: join(runTmp ?? join(wt, LEAN_DIR), "toolchain", "bin") }));
      if (tc?.summary) {
        toolchain = { env: tc.env ?? null, summary: tc.summary };
        ev({ event: "TOOLCHAIN_PINNED", pins: tc.summary, shims: tc.shims });
        T.decisions.push(tc.env ? `Toolchain pinned on the runner PATH: ${tc.summary}` : `Toolchain pins detected (no shim): ${tc.summary}`);
      }
      if (tc?.warning) { T.anomalies.push(tc.warning); ev({ event: "TOOLCHAIN_WARNING", warning: tc.warning }); }
      for (const n of tc?.notes ?? []) T.anomalies.push(n);
    } catch (e) { T.anomalies.push(`Toolchain detection failed (host toolchain used): ${String(e?.message ?? e).slice(0, 200)}`); }
    // #5434: deps, heavy shims and env.setup overlap the plan session (read-only); gateSetup() awaits them before anything that builds or runs commands.
    let setupSettled = false;
    const setupStep = (step, t) => ev({ event: "LANE_SETUP_TIMING", step, ms: now() - t });
    let depsSettled = () => {};
    const depsP = new Promise((res) => { depsSettled = res; }); // #5804: the install result alone, read before the first session
    const setupP = (async () => {
    // #4220: link node_modules/.venv from the shared cache keyed by lock hash (or install once and publish). Never fails the run.
    // After 2b (#4347): installs run with the toolchain env, so a pm only its shim provides resolves; no env is the host PATH.
    // ---- 2c. heavy-step shims (#4169): after the toolchain (a heavy shim's real binary is the pinned toolchain shim); #6207: concurrent with the dependency install, awaited before env.setup ----
    const shimsP = (async () => {
    const tH = now();
    if (heavyOn) {
      try {
        const root = runTmp ?? join(wt, LEAN_DIR), binDir = join(root, "heavy", "bin"), path0 = toolchain?.env?.PATH ?? process.env.PATH ?? "";
        // #5592: a tool that only exists in a project's .venv/bin or node_modules/.bin (poetry/uv in-project venv, monorepo service) is shimmed too, so the preflight probe and the shim agree
        let tracked = []; try { tracked = String(await git(["ls-files"])).split("\n").map((x) => x.trim()).filter(Boolean); } catch { /* no git listing */ }
        const path = withLocalBins(path0, projectBinDirs(wt, tracked));
        const names = await (io.writeHeavyShims ?? writeHeavyShims)(binDir, { path });
        if (names?.length) {
          heavyWaitsFile = join(root, "heavy-waits.jsonl");
          const pinned = /^\d+$/.test(String(process.env.FORGE_HOST_PARALLELISM ?? "").trim()) && Number(process.env.FORGE_HOST_PARALLELISM) > 0;
          heavyEnv = { PATH: path ? `${binDir}${delimiter}${path}` : binDir, FORGE_HEAVY_WAITS: heavyWaitsFile, ...(pinned ? { FORGE_HEAVY_PARALLELISM_PINNED: "1" } : {}),
            ...Object.fromEntries([["FORGE_HEAVY_MAX", heavyCfg.max], ["FORGE_HEAVY_STEP_MEM_MB", heavyCfg.step_mem_mb], ["FORGE_HEAVY_RESERVE_MB", heavyCfg.reserve_mb]].filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, String(v)])) };
          ev({ event: "HEAVY_SHIMS", names });
        }
      } catch (e) { T.anomalies.push(`Heavy-step shims not written (builder steps ungated): ${String(e?.message ?? e).slice(0, 200)}`); }
    }
    setupStep("heavy_shims", tH);
    })();
    if (io.deps?.prepare) {
      const tD = now();
      let res;
      try { res = await io.deps.prepare({ wt, repoKey: depcacheNamespace({ repo, fallback: repoKey(cwd) }), env: toolchain?.env ?? undefined }); } catch (e) { res = [{ status: "failed", eco: null, key: null, ms: 0, reason: String(e?.message ?? e).slice(0, 300) }]; }
      depResults = Array.isArray(res) ? res : []; // #5447: classified against the changed files at the gate
      setupStep("deps", tD);
      for (const r of Array.isArray(res) ? res : []) {
        ev({ event: "DEPS_PREPARED", status: r?.status ?? null, eco: r?.eco ?? null, key: r?.key ?? null, ms: r?.ms ?? null, reason: r?.reason ?? null });
        if (r?.restore) { // #5819: a failed publish/materialize touched tracked files; depcache checked them out again
          ev({ event: "DEPS_WORKTREE_RESTORED", eco: r.eco ?? null, status: r.status ?? null, ...r.restore });
          T.anomalies.push(r.restore.error ? `Dependency cache (${r.eco}): restoring tracked files after a failed ${r.status} failed: ${r.restore.error}` : `Dependency cache (${r.eco}): ${r.restore.restored} tracked file(s) missing after a failed ${r.status} were restored${r.restore.missing ? ` (${r.restore.missing} still missing)` : ""} (#5819)`);
        }
        if (r?.eco) T.decisions.push(`Dependencies (${r.eco}${r.key ? ` ${r.key}` : ""}): ${r.status}${r.reason ? ` (${r.reason})` : ""}${Number.isFinite(r.ms) ? ` in ${Math.round(r.ms / 100) / 10}s` : ""}`);
      }
    }
    depsSettled();
    await shimsP;
    if (typeof envSetup === "string" && envSetup.trim()) {
      const tE = now();
      let r;
      if (!io.runSetup) r = { exit: 1, stderr: "no setup effect is configured" };
      else { try { r = await heavyStep("setup", () => io.runSetup({ cwd: wt, command: envSetup, env: laneEnv() })); } catch (e) { r = { exit: 1, stderr: String(e?.message ?? e) }; } }
      ev({ event: "ENV_SETUP", exit: r?.exit ?? 1 }); setupStep("env_setup", tE);
      if (r?.exit !== 0) {
        const tail = String(r?.stderr || r?.stdout || "").trim().slice(-800);
        T.anomalies.push(`Environment error: forge.yaml env.setup exited ${r?.exit ?? "?"}; the build did not run`);
        return () => needsHuman(`Environment error (not a build failure): forge.yaml \`env.setup\` (\`${envSetup.slice(0, 200)}\`) exited ${r?.exit ?? "?"} in the fresh worktree, so the build was not started. Fix the setup command or the environment, then rerun.${tail ? `\n\n\`\`\`\n${tail}\n\`\`\`` : ""}`, OUTCOME_CODES.ENV_SETUP_FAILED);
      }
      T.decisions.push("forge.yaml env.setup ran once in the fresh worktree");
    }
      return null;
    })().finally(() => { setupSettled = true; depsSettled(); });
    setupWait = setupP;
    let depsDone = false; depsP.then(() => { depsDone = true; });
    const TIMED_OUT = Symbol("timed-out");
    /** #5434: `p` or TIMED_OUT after `ms` (0 = no bound); a rejection is null. The work keeps running. */
    const within = (p, ms) => new Promise((res) => { const t = ms > 0 ? setTimeout(() => res(TIMED_OUT), ms) : null; Promise.resolve(p).then((v) => { clearTimeout(t); res(v); }, () => { clearTimeout(t); res(null); }); });
    /** #5434: the setup is awaited (the residual wait is the deps_install phase); a failed env.setup ends the lane needs-human. Returns the terminal or null. */
    let setupFail;
    const gateSetup = async () => {
      if (setupFail === undefined) { const r = setupSettled ? await setupP : await phaseLedger.during("deps_install", () => setupP); setupFail = typeof r === "function" ? await r() : null; }
      return setupFail;
    };
    /** #5804: an install that could not start for a missing tool ends the lane env.tool_missing before any (further) builder session.
     * Same evidence line as the validate-time stop, so orchestrate's recovery (same tools, same host) classifies it alike. */
    let toolStopped = null;
    const toolStop = async (files = []) => {
      if (toolStopped) return toolStopped;
      const miss = toolMissingInstalls(depResults, { files });
      if (!miss.length) return null;
      const tools = [...new Set(miss.map((m) => m.tool))].join(", ");
      ev({ event: "PREFLIGHT_TOOL_MISSING", tools: miss.map((m) => m.tool), before_first_session: !firstSession });
      T.anomalies.push(`Dependency install could not start (${miss.map((m) => m.label).join("; ")}); the lane ended before ${firstSession ? "implementing" : "any builder session"}`);
      toolStopped = await needsHuman(`Environment error (not a conformance failure): the host is missing ${tools}, so validate command(s) could not run; the dependency install stopped, and the lane ended before ${firstSession ? "the builder implemented" : "any builder session"}; nothing merged:\n${miss.map((m) => `- env.tool_missing: dependency install stopped (${m.label}) (environment, not the change)`).join("\n")}\n\nInstall it on the host or run the check through the repo's own toolchain, then rerun.`, OUTCOME_CODES.ENV_TOOL_MISSING);
      return toolStopped;
    };
    /** #5804: gateSetup() plus the missing-tool stop (root install, or a sub-project `files` fall under), before a session that builds. */
    const gateBuild = async (files = []) => (await gateSetup()) ?? (await toolStop(files));
    const names = (out) => String(out).split("\n").map((s) => s.trim()).filter(Boolean);
    // #4160: files the branch touched (three-dot) whose content still differs from the base tip (two-dot); a file merged
    // in from the base by a base-sync equals the base and drops out of the scope check.
    const changedFiles = async () => {
      const touched = names(await git(["diff", "--name-only", `${base}...HEAD`])).filter((f) => !isToolState(f)); // #4786
      if (!touched.length) return touched;
      const differs = new Set(names(await git(["diff", "--name-only", base, "HEAD"])));
      return touched.filter((f) => differs.has(f));
    };
    /** #5079: verification.coupled_files failures for the lane diff ([] when unconfigured; added files only read when a rule needs them) */
    const coupledOf = async (files) => {
      const rules = parseCoupled(coupledFiles);
      if (!rules.length) return null;
      const addedFiles = rules.some((r) => r.addedOnly) ? names(await git(["diff", "--name-only", "--diff-filter=A", `${base}...HEAD`]).catch(() => "")) : [];
      return coupledFailures({ rules, changedFiles: files, addedFiles });
    };
    /** #5237: relaxed rules in declared review.risk_paths files ({relaxations, negatives}); empty when no glob matches or git fails */
    let relaxations = [];
    const relaxationsOf = async (files) => {
      const empty = { relaxations: [], negatives: 0 };
      if (!riskPathHits(files, riskPaths).length) return empty;
      try { return analyzeRelaxations({ diff: String(await git(["diff", "-U0", `${base}...HEAD`])), riskPaths }); } catch { return empty; }
    };
    /** #4364: the last `forgedock check` record vs the current tree: skipped|stale|red|green; any read or git error is skipped. */
    const selfCheckNow = async () => {
      try { return selfCheckState(JSON.parse(await io.fs.read(`${wt}/${SELF_CHECK_FILE}`)), await worktreeFingerprint({ git, base })); } catch { return "skipped"; }
    };
    /** The builder's in-session check runs (`forgedock conformance check`, `check contract`), copied into the run log once each; sets preflightSum. */
    let preflightSeen = 0;
    const syncPreflight = async () => {
      let events = [];
      try { events = parsePreflightEvents(await io.fs.read(`${wt}/${PREFLIGHT_LOG_FILE}`)); } catch { /* none recorded */ }
      for (const e of events.slice(preflightSeen)) ev({ ...e, event: e.event, by: "builder" });
      preflightSeen = events.length;
      preflightSum = preflightSummary(events);
      preflightEvents = events; precheckSum = precheckSummary(events);
      return preflightSum;
    };
    /** forge#4195: scripts/hotspots.sh facts in the worktree, or null (no io.hotspots, script failure): never fails a run. */
    let hotCfgNoted = false;
    const hotspotsOf = async (args) => {
      if (!io.hotspots) return null;
      const config = existsSync(join(cwd, "forge.yaml")) ? join(cwd, "forge.yaml") : null; // #5163: forge.yaml is often gitignored, so the worktree has none
      const h = await io.hotspots({ cwd: wt, config, ...args }).catch(() => null);
      if (!(h && typeof h === "object" && Array.isArray(h.files))) return null;
      if (h.config_source === null && !hotCfgNoted) { hotCfgNoted = true; T.anomalies.push("hotspot_config_missing: no forge.yaml readable for the hotspot gate (exclude_globs and generated_paths not applied; defaults used)"); }
      return h;
    };
    /** #4271: a bug lane with lean.repro_test on; refactor:split lanes never set it (no plan call, no repro_test). */
    const reproOn = () => reproTest !== "off" && isBugIssue(iss?.labels);
    let reproNoted = false;
    /** #4271: the frozen repro_test's red-green words for precheck, or null (gate off, "none", no io.redGreen). */
    const reproOf = async (c) => {
      const t = c?.repro_test;
      if (!reproOn() || !io.redGreen || !t || typeof t !== "object") {
        if (reproOn() && t === "none" && !reproNoted) { reproNoted = true; T.decisions.push(`repro_test: none (${String(c.repro_test_reason ?? "").slice(0, 200)})`); }
        return null;
      }
      const rg = await heavyStep("precheck", () => io.redGreen({ cwd: wt, base, command: String(t.command), env: laneEnv() })).catch(() => null);
      let words = rg?.base && rg?.head ? rg : { base: "UNRUNNABLE", head: "UNRUNNABLE" };
      if (words.head === "FAILED" && io.runCommand) { // #5020: a head that failed because a tool or env is missing is env.repro_unrunnable, not a red-green verdict
        const hr = await io.runCommand({ command: String(t.command), cwd: wt, timeoutMs: 120000, env: laneEnv() }).then((x) => x?.r ?? x).catch(() => null);
        if (hr && hr.output != null) words = { ...words, headOutput: String(hr.output) }; // #5732: the head run's output goes into the failure detail
        // release review BUG-1: a module the repo tracks is the change's own failure, never an env miss (same repoHas as the validate rerun)
        const repoHas = repoTracks(String(await git(["ls-files"]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean));
        if (reproEnvMiss(hr, { command: String(t.command), repoHas })) words = { ...words, head: "UNRUNNABLE" };
      }
      { const { headOutput: _h, baseOutput: _b, ...w } = words; ev({ event: "REPRO_RED_GREEN", ...w }); } // #5732: outputs stay out of events
      T.decisions.push(`repro_test ${t.path ?? ""}${t.id ? ` ${t.id}` : ""}: BASE=${words.base} HEAD=${words.head}`);
      if (reproQuality !== "off" && words.base === "FAILED" && words.head === "RAN") words = { ...words, ...(await reproQualityOf(t)) };
      return words;
    };

    /** #5446: patch-echo + targeted mutation of the fix; {quality, enforce}. Never throws (a dirty tree after a mutation is an anomaly). */
    const reproQualityOf = async (t) => {
      try {
        const files = (await changedFiles()).filter((f) => !isTestPath(f));
        const srcDiff = files.length ? String(await git(["diff", "-U0", `${base}...HEAD`, "--", ...files])) : "";
        const tests = (await changedFiles()).filter((f) => isTestPath(f));
        const testDiff = tests.length ? String(await git(["diff", "-U0", `${base}...HEAD`, "--", ...tests])) : "";
        const echo = patchEcho({ testDiff, srcDiff });
        const m = echo ? { results: [] } : await runReproMutations({ mutations: mutationsOf(srcDiff), command: String(t.command), git, runCommand: async (a) => io.runCommand(a).then((x) => x?.r ?? x), cwd: wt, env: laneEnv(), readFile: io.fs.read, writeFile: io.fs.write });
        const quality = classifyRepro({ repro_test: t, echo, mutations: m.results });
        reproQ = quality;
        ev({ event: "REPRO_QUALITY", quality, mutations: m.results.map((x) => `${x.kind}:${x.file}:${x.line}:${x.status}`), ...(m.skipped ? { skipped: m.skipped } : {}) });
        T.decisions.push(`repro_quality: ${quality}`);
        return { quality, enforce: reproQuality === "enforce" };
      } catch (e) { T.anomalies.push(`repro_quality: ${String(e?.message ?? e).slice(0, 200)}`); return {}; }
    };

    // ---- 3. builder: plan call -> frozen contract -> implement call in the same session ----
    phaseLedger.enter("plan");
    let result = null, attemptN = 0, reviewN = 0;
    const lastSubject = resumed ? String(await git(["log", "-1", "--format=%s"]).catch(() => "")).trim() : "";
    const fromCheckpoint = lastSubject.startsWith("wip(forge): checkpoint");
    const hasCommits = resumed ? (await changedFiles()).length > 0 : false;
    // Requirements may only be quoted from the issue and trusted comments: an untrusted commenter cannot add a contract requirement.
    const trustedOf = (i) => (i.comments ?? []).filter(isTrustedIssueComment); // #4467: gh shape, the App has no [bot]
    // #4297: engine-posted `<!-- FORGE:` comments (FORGE:CONTEXT carries linked-issue text) are never quotable, as in scopeText
    const isEngineComment = (b) => b.trimStart().startsWith("<!-- FORGE:");
    const textOf = (i, tc) => [i.title, i.body ?? "", ...tc.map((c) => String(c?.body ?? "")).filter((b) => !isEngineComment(b))].join("\n\n");
    let trustedComments = trustedOf(iss), issueEdited = false;
    factsSeen = trustedComments.map((c) => c?.body);
    let issueText = textOf(iss, trustedComments);
    let scopeHash = contractHash(scopeText(iss, trustedComments)); // #4265: the edit signal and the frozen contract's provenance
    { const m = resolveContextMode(o.contextPack, ctxCfg, { milestone, parent: parentOf(iss.body ?? "") }); if (m !== ctxCfg.mode) { ctxCfg = { ...ctxCfg, mode: m }; T.decisions.push(`Context pack (${m}): lane has a milestone or parent epic (#5340)`); } }
    ctxLane = laneType({ resumed: Boolean(resumed || salvagedRef), attempts: priorAttempts(iss.body, trustedComments), body: iss.body });
    /**
     * forge#4275: compile (or read from the cache) the context pack, log CONTEXT_PACK and post FORGE:CONTEXT. Off, no
     * io.contextFacts or any failure gives null: never fails a run. The pack never enters issueText (contract quotes).
     */
    async function contextPackStep() {
      const tPits = now(), pits = await lanePitfalls();
      setupStep("pack_pitfalls", tPits);
      if (ctxCfg.mode === "off" || !io.contextFacts) return null;
      try {
        const tGh = now();
        const headSha = String(await git(["rev-parse", base])).trim();
        // #4316: linked-issue states are part of the key; a failed lookup only drops them from it
        const links = await linkStateStamp({ gh: ghc, repo, issue, body: iss.body }).catch(() => "");
        setupStep("pack_gh_reads", tGh);
        const tCp = now();
        const r = await contextPackFor({ cfg: ctxCfg, issue, repo, headSha, cacheDir: dir, fs: io.fs, stamp: { scope: scopeHash, attempts: priorAttempts(iss.body, trustedComments), links, pitfalls: pits.map((x) => x.sig) },
          gather: () => io.contextFacts({ milestone, repo, issue, iss, comments: trustedComments, cwd: wt, checkout: cwd, base, sources: ctxCfg.sources, days: ctxCfg.days, now: now(), pitfalls: pits }) });
        setupStep("pack_compile", tCp); packDoneAt = now();
        const p = r.pack;
        const inPack = Array.isArray(p.pitfalls) ? p.pitfalls : [];
        pitMatched = inPack.filter((x) => x.match === "files").length;
        // #4375: which pitfalls were in the pack (signatures only, run log only: never telemetry or a comment)
        const rec = { event: "CONTEXT_PACK", mode: ctxCfg.mode, ...ctxAb, lane_type: ctxLane, sources: p.sources, found: p.found, bytes: p.bytes, items: p.items, truncated: p.truncated,
          hash: p.hash, cached: r.cached, ...(p.recall ? { recall: p.recall.present ? "present" : "absent" } : {}), ...(r.errors?.length ? { errors: r.errors } : {}) };
        ev({ ...rec, pitfalls: inPack }); await emit(rec);
        if (p.truncated) ev({ event: "CONTEXT_PACK_TRUNCATED", dropped_items: p.truncated, dropped_bytes: p.dropped_bytes ?? 0, budget_bytes: ctxCfg.budgetBytes }); // #6734
        const seen = trustedComments.some((c) => hasSection(c?.body, "FORGE:CONTEXT") && String(c.body).includes(`hash ${p.hash})`));
        if (p.items && !seen) { try { await post("FORGE:CONTEXT", renderContextRecord(p, { mode: ctxCfg.mode, laneType: ctxLane })); } catch { /* best effort */ } }
        T.decisions.push(`Context pack (${ctxCfg.mode}): ${p.items} item(s), ${p.bytes} bytes${p.truncated ? `, ${p.truncated} dropped` : ""}, ${ctxCfg.mode === "on" ? "given to the builder" : "recorded only"}`);
        return p;
      } catch (e) { T.anomalies.push(`Context pack not compiled (builder prompt unchanged): ${String(e?.message ?? e).slice(0, 200)}`); return null; }
    }
    /** #4375: tick the repo's lane clock (pitfall aging) and select its pitfalls for this issue; [] without io.pitfalls or on any error. */
    async function lanePitfalls() {
      if (!io.pitfalls) return [];
      try {
        await io.pitfalls.append(repo, { t: "lane", run: runId, ts: new Date(now()).toISOString() });
        if (!ctxCfg.sources.includes("pitfalls")) return [];
        return selectPitfalls(foldPitfalls(await io.pitfalls.read(repo), { maxAge: ctxCfg.pitfallLanes }), { paths: namedPaths(iss.body ?? "") });
      } catch { return []; }
    }
    /** #4188: the builder reads the live issue, so quotes are checked against the current text, not the RUN_START snapshot. Best effort. */
    async function refreshIssue(stage) {
      let next;
      try { next = JSON.parse(String(await ghc(["issue", "view", String(issue), "-R", repo, "--json", "number,title,body,state,comments,labels,updatedAt,createdAt"]))); } catch { return; }
      if (!next || typeof next !== "object") return;
      const tc = trustedOf(next), text = textOf(next, tc);
      if (contractHash(issueText) === contractHash(text)) return;
      // #4265: the engine's own writes (FORGE:STATE, FORGE:* comments) refresh the text but are not an issue edit
      const old = scopeHash, now = contractHash(scopeText(next, tc));
      iss = next; trustedComments = tc; factsSeen = tc.map((c) => c?.body); issueText = text; scopeHash = now;
      if (old === now) return;
      issueEdited = true;
      ev({ event: "ISSUE_EDITED", old, new: now, stage });
      T.decisions.push(`Issue edited during the run (${old} -> ${now}); ${stage} uses the current text`);
    }
    // Declared before endIfBlocked, which reads `frozen` (#6425); it is first assigned in the plan step below.
    let thinRound = null, thinTr = null, thinBuildText = "", thinHead = null, thinVerify = null, thinAdjudicate = null, thinPersist = null, thinSnap = null, thinGatedHash = null, thinState = null, thinProbedHead = null, thinGateDet = null; // #6769: adjudicator effect, artifact writer, the artifact snapshot, the contract hash the probes gate, the probe state, the head the probes last ran on, the merge gate stuck detector
    let thinGated = false, thinRecheck = null, thinGate = null; // #6769: thinGate is the merge-time probe gate (thinMergeGate, below); #6768: set by the thin lane once its probes gate the merge; every guard below is a no-op while false; thinRecheck re-runs them at a moved head
    let frozen = null, hash = null, planned = false, files = [], split = null, planMisses = null; // planMisses (#5331): validate preflight misses from this run
    /** A typed block ends the run; an untyped one climbs the #6425 ladder (env end, contract recovery, one fresh top session, else one corrective resume). `freshBase`: the plan prompt when no contract is frozen yet. */
    async function endIfBlocked(freshBase = null) {
      let block = result?.status === "blocked" ? await resolveBlock(result) : null;
      if (block?.kind === "untyped" && sessionId) { // #4124: one corrective resume before any untyped block can reach needs-human
        const cls = classifyUntypedBlock({ problem: block.problem, summary: result.summary });
        const rt = route ?? preRoute; // the plan runs on the provisional route (#5810)
        let action = blockAction({ kind: cls.kind, route: rt, escalated });
        const fromTier = escalated ? "top" : rt?.tier ?? "top";
        if (action === "escalate" && !frozen && !freshBase) action = "resume"; // no task prompt to hand a fresh session
        const rec = { event: "BLOCK_ESCALATION", kind: cls.kind, from_tier: fromTier, action, reason: cls.reason };
        ev(rec); await emit(rec);
        if (action === "end-env") {
          T.decisions.push(`Builder block (${block.problem}) is an environment gap (${cls.reason}); ended as ${cls.code}, no builder resume`);
          return await needsHuman(`Environment error (not a builder block): ${cls.reason}: ${block.problem}\n\nNo builder resume was spent; the lane is recovered where the tool, placement or capability exists.`, cls.code);
        }
        if (action === "contract") {
          T.decisions.push(`Builder block (${block.problem}) names an invalid validate command; routed to contract recovery, no builder resume`);
          return await needsHuman(`Contract defect (not a builder block): ${block.problem}\n\nNo builder resume was spent; recovery re-plans the validate command.`, cls.code);
        }
        if (action === "escalate") {
          escalated = true;
          const e = { event: "BUILDER_ESCALATED", from: rt.model, to: builderModel ?? "default", trigger: "block" };
          ev(e); await emit(e);
          T.decisions.push(`Builder block rejected (${block.problem}); escalated from ${rt.model} to the top model in a fresh session`);
          const stat = String(await git(["diff", "--stat", `${base}...HEAD`, "--", ".", `:!${LEAN_DIR}`]).catch(() => ""));
          const task = blockEscalationTask(block.problem, stat);
          const prompt = frozen ? fixSessionPrompt({ task, stat, base, contract: frozen, title: iss?.title ?? "", summary: issueSummary(iss?.body), onTruncate: fixTrunc }) : `${freshBase()}\n\n${task}`;
          await builder(++attemptN, prompt, null, false, () => prompt, { model: null, mode: "fresh", keepSession: true, trigger: "block_escalation" });
        } else {
          T.decisions.push(`Builder block rejected (${block.problem}); resumed once`);
          await builder(++attemptN, blockCorrectionPrompt(block.problem), sessionId, false, undefined, { trigger: "block_correction" });
        }
        result = await readResult();
        block = result?.status === "blocked" ? await resolveBlock(result) : null;
      }
      return block ? await endBlocked(block, result.summary) : null;
    }
    /**
     * File (or append to) the parent's one batched follow-up issue for these requirements, then verify each tracking issue is open.
     * #5141: the whole step is retried in-lane (3 attempts, 5s then 15s): the script is idempotent (claim marker /
     * FORGE:DEFERRED_FROM lookup, checklist dedup, duplicate close), so only a persistent failure defers the run.
     * A malformed TSV (DEFERRED_TSV=INVALID) is deterministic and never retried. #5141: when the retries are spent the run
     * keeps going (keep): the untracked requirements join pendingFollowups, recorded in FORGE:STATE and filed after the merge.
     */
    async function track(reqs, why, { keep = true } = {}) {
      const fail = (detail, final = true) => Object.assign(new Error(detail), { deferCode: OUTCOME_CODES.FOLLOWUP_UNAVAILABLE, deferDetail: `${detail}; nothing merged, rerun to retry`, final });
      if (!io.fileFollowups) throw fail("no follow-up filing effect is configured");
      const items = followupItems(reqs, { now: now() });
      const attempt = async () => {
        let filed;
        try { filed = await io.fileFollowups({ parent: issue, repo, items, milestone, defaultMilestone: o.followupsDefaultMilestone ?? null, lane, batchId: o.batchId ?? null, rollupLabel: o.followupsRollupLabel ?? null, ownerTracker: o.ownerTracker ?? null, postdeployRollup: o.postdeployRollup ?? null, ledgers: o.ledgers ?? null }); } catch (e) {
          throw fail(`filing the follow-up issue failed: ${String(e?.message ?? e).slice(0, 200)}`, /DEFERRED_TSV=INVALID/.test(`${e?.stdout ?? ""}${e?.message ?? ""}`));
        }
        for (const [i, r] of reqs.entries()) {
          if (recorded.has(i)) continue; // tracked in an earlier attempt: keeps its r.tracked, never re-counted
          const n = Number(filed?.[items[i].key]);
          if (!Number.isSafeInteger(n) || n <= 0) throw fail(`no tracking issue was returned for ${r.id}`, false);
          let st = null;
          try { st = JSON.parse(String(await ghc(["issue", "view", String(n), "-R", repo, "--json", "number,state"]))); } catch { st = null; }
          if (String(st?.state).toUpperCase() !== "OPEN") throw fail(`tracking issue #${n} for ${r.id} is not open or unreadable`, false);
          recorded.add(i);
          r.tracked = `#${n}`;
          const f = followupsFiled.find((x) => x.issue === n && x.class === items[i].class); // #5078: grouped per issue and class
          if (f) f.count += 1; else followupsFiled.push({ issue: n, class: items[i].class, count: 1 });
        }
      };
      const recorded = new Set();
      const waits = [5000, 15000];
      for (let k = 0; ; k++) {
        try { await attempt(); break; } catch (e) {
          if (e.final || (k >= waits.length && !keep)) throw e;
          if (k >= waits.length) { // #5141: keep the merge-capable work; the close step files these after the merge
            const left = reqs.filter((_, i) => !recorded.has(i));
            for (const r of left) if (!pendingFollowups.some((p) => p.req === r)) pendingFollowups.push({ req: r, why });
            T.anomalies.push(`follow-up filing failed ${k + 1} times (${String(e.message).slice(0, 160)}): ${left.map((r) => r.id).join(", ")} pending, filed after the merge (FORGE:DEFERRED_FROM: #${issue})`);
            break;
          }
          T.decisions.push(`Follow-up filing attempt ${k + 1} failed (${String(e.message).slice(0, 160)}); retrying in-lane in ${waits[k] / 1000}s`);
          await sleep(waits[k]);
        }
      }
      const done = reqs.filter((r) => r.tracked);
      if (!done.length) return;
      const buckets = Object.entries(bucketTally(done)).map(([k, c]) => `${k}:${c}`).join(","); // #4724
      T.decisions.push(`Tracked ${done.map((r) => `${r.id} (${r.disposition})`).join(", ")} in ${[...new Set(done.map((r) => r.tracked))].join(", ")} (${why}; buckets ${buckets})`);
    }
    /**
     * #4328: probe the host for the tools and modules a contract's validate commands need; #4393: then flag `$NAME`s the lane
     * env leaves empty and run each remaining command once on the base worktree (io.preflightRun). The misses; [] without either hook.
     */
    /** #5020: forge.yaml validate.recipes rewrite frozen commands; a check-less post-deploy requirement becomes a defer to the orchestrator. */
    const genChecks = {}; // #5468: generated post-deploy check entries, committed with the lane
    async function persistGenChecks() {
      if (!Object.keys(genChecks).length || !io.fs?.write) return;
      try {
        const cur = await io.fs.read(`${wt}/${CHECKS_FILE}`).catch(() => "");
        await io.fs.write(`${wt}/${CHECKS_FILE}`, mergeCheckEntries(cur, genChecks));
        await git(["add", "--", CHECKS_FILE]); await git(["commit", "--no-verify", "-m", "chore(forge): generated post-deploy checks for production-only e2e requirements (#5468)"]);
      } catch (e) { T.anomalies.push(`generated post-deploy checks not committed: ${String(e?.message ?? e).slice(0, 160)}`); }
    }
    let freezeTracked = []; // #5683: tracked paths, for the sub-project venv rewrite at freeze
    /** #5683: name -> the sub-project dir whose tracked manifest declares it (a project dependency, not a host tool), else null. */
    async function depOwnerOf() {
      const files = String(await git(["ls-files"]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean), texts = new Map();
      for (const f of files) if (/(^|\/)(package\.json|pyproject\.toml|requirements[\w.-]*\.txt)$/.test(f) && !f.split("/").includes("node_modules")) texts.set(f, String(await io.fs.read(`${wt}/${f}`).catch(() => "")));
      return { files, owner: (name) => manifestDepOwner(name, files, (f) => texts.get(f) ?? "") };
    }
    let reproRecipe = false; // #5732: a validate recipe rewrote repro_test, so its env-provisioning steps are the repo's own
    function freezeRewrites(c) {
      const r = applyValidateRecipes(c, validateRecipes);
      const pd = (id, cmd0) => { // #5727: a frozen command names forgedock by its portable placeholder, never an install path
        const cmd = portableForgedockPaths(cmd0);
        if (cmd !== cmd0) T.decisions.push(`forgedock install path made portable in ${id}: \`${cmd0}\` -> \`${cmd}\``);
        const to = rewriteProjectDirCommand(cmd); if (to !== cmd) T.decisions.push(`project-dir rewrite of ${id}: \`${cmd}\` -> \`${to}\``); return to;
      };
      if (r.contract && typeof r.contract === "object") { // #5234
        if (Array.isArray(r.contract.validate)) r.contract = { ...r.contract, validate: r.contract.validate.map((v) => (v && typeof v.command === "string" ? { ...v, command: pd(v.id, v.command) } : v)) };
        const t = r.contract.repro_test;
        if (t && typeof t === "object" && typeof t.command === "string") r.contract = { ...r.contract, repro_test: { ...t, command: pd("repro_test", t.command) } };
      }
      for (const x of r.applied) T.decisions.push(`validate recipe rewrote ${x.id}: \`${x.from}\` -> \`${x.to}\``);
      if (r.applied.some((x) => x.id === "repro_test")) reproRecipe = true; // #5732: recipe-authored env setup is allowed in repro_test
      const vr = rewriteSubprojectVenv(r.contract, freezeTracked, (rel) => existsSync(join(wt, rel))); // #5683
      r.contract = vr.contract;
      for (const x of vr.applied) T.decisions.push(`sub-project venv rewrite of ${x.id}: \`${x.from}\` -> \`${x.to}\``);
      // #5753: a pytest path CI runs in another env (working-directory + poetry/uv run) runs there, not under a bare interpreter
      const ciTexts = (validateCatalogSources ?? DEFAULT_CATALOG_SOURCES).map((p) => { try { return readFileSync(join(wt, p), "utf8"); } catch { return ""; } });
      const ce = rewriteToCiEnv(r.contract, deriveTestEnvMap(ciTexts), freezeTracked, (rel) => existsSync(join(wt, rel)));
      r.contract = ce.contract;
      for (const x of ce.applied) T.decisions.push(`CI test-env rewrite of ${x.id}: \`${x.from}\` -> \`${x.to}\``);
      r.contract = foldRegression(r.contract); // #5448: the blast-radius regression set runs as validate G# entries
      const e = autoPostDeployE2e(r.contract); // #5468: production-only e2e/manual rows become post-deploy with a generated check
      for (const x of e.converted) { if (x.check) genChecks[x.check] = x.entry; T.decisions.push(`Production-only e2e/manual requirement ${x.id} frozen as post-deploy with ${x.check ? `generated check ${x.check}` : "no check (production observation window)"}`); }
      r.contract = e.contract;
      const d = deferChecklessPostDeploy(r.contract);
      if (d.converted.length) T.decisions.push(`Post-deploy with no registered check deferred to the orchestrator: ${d.converted.join(", ")}`);
      return d.contract;
    }
    /**
     * #6269: resolve the real executable of every validate command in the lane's own image or sandbox before any builder spend.
     * A missing tool is provisioned (remote sandbox only: never apt on a host), rewritten to an available equivalent or its check
     * marked out of band; a command that cannot run is not frozen. One VALIDATE_TOOL_PROBE event per freeze. Never throws.
     */
    let probeSeed = null; // probe command -> rc of the tool probe, consumed by the next preflightValidates only
    async function toolProbeStep(contract) {
      if (!io.probeCommand || !contract || typeof contract !== "object" || !Array.isArray(contract.validate)) return contract;
      const t0 = now();
      try {
        const files = String(await git(["ls-files"]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean);
        const env = laneEnv(), local = projectBinDirs(wt, files);
        if (local.length) env.PATH = withLocalBins(env.PATH ?? process.env.PATH ?? "", local);
        const dep = await depOwnerOf(), repoHas = repoTracks(files);
        const sandbox = o.placement?.where === "remote" && io.runCommand, seen = new Map();
        const r = await probeValidateTools({
          contract, repoHas, replaceable: o.placement?.where === "remote", owned: (t) => t === "forgedock" || dep.owner(t) !== null,
          probe: (command) => io.probeCommand({ command, cwd: wt, timeoutMs: 15000, env }).then((x) => x?.rc ?? 127, () => 127).then((rc) => { seen.set(command, rc); return rc; }),
          install: sandbox ? async (cmds) => { for (const command of cmds) { const x = await io.runCommand({ command, cwd: wt, timeoutMs: 600000, env: laneEnv() }).catch(() => ({ rc: 1 })); if ((x?.rc ?? 0) !== 0) return { ok: false }; } return { ok: true }; } : null,
        });
        if (!r.provision.length) probeSeed = seen; // an install changes what a later probe sees: no reuse then
        if (r.summary.missing === 0 && !r.provision.length) return contract; // nothing to say: an image with every tool stays event-free
        const e = toolProbeEvent(r, { image: o.laneImage ?? process.env.FORGEDOCK_LANE_IMAGE ?? null, ms: now() - t0 });
        ev(e); try { await emit(e); } catch { /* telemetry is best effort */ }
        for (const x of r.results) {
          if (x.status === "rewritten") T.decisions.push(`Validate tool probe rewrote ${x.id}: \`${x.command}\` -> \`${x.rewritten}\` (the lane image lacks the original executable)`);
          else if (x.status === "provisioned") T.decisions.push(`Validate tool probe provisioned the tool ${x.id} needs in the lane sandbox`);
          else if (x.status === "out_of_band") T.decisions.push(`FORGE:DECISION: validate ${x.id} (\`${x.command}\`) is out of band: ${x.reason}; it is not frozen and CI runs it`);
          else if (x.status === "unresolved") T.anomalies.push(`Validate tool probe: ${x.id} cannot run here (${x.reason}); left for the contract correction`);
        }
        return r.changed ? r.contract : contract;
      } catch { return contract; } // a probe fault must never block a lane
    }
    const imageManifest = loadImageManifest();
    async function preflightValidates(contract) {
      for (const d of hostEnvDefects()) { T.anomalies.push(`Host environment defect (${d.code}): ${d.detail}`); ev({ event: "HOST_ENV_DEFECT", code: d.code, detail: d.detail }); } // #5917: an env defect, never a miss that blames the contract
      if ((!io.probeCommand && !io.preflightRun) || !contract || typeof contract !== "object") return [];
      const files = String(await git(["ls-files"]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean);
      const env = laneEnv(), missing = new Set(), misses = []; // #4325: the env the validate commands run with
      // #5592: tools resolve where the lane runs them from: project-local .venv/bin and node_modules/.bin (as the heavy shims do)
      const local = projectBinDirs(wt, files);
      if (local.length) env.PATH = withLocalBins(env.PATH ?? process.env.PATH ?? "", local);
      if (io.probeCommand) {
        const { probes, dropped } = preflightProbes(contract, { repoHas: repoTracks(files), provided: (t) => manifestProvides(imageManifest, t) });
        if (dropped) T.anomalies.push(`Validate preflight probed ${probes.length} tool(s); ${dropped} more not probed`);
        for (const p of probes) {
          if (p.needs && missing.has(p.needs)) continue;
          let r;
          if (probeSeed?.has(p.probe)) r = { rc: probeSeed.get(p.probe) }; // #6269: the tool probe just ran this exact command in this lane
          else try { r = await io.probeCommand({ command: p.probe, cwd: wt, timeoutMs: 15000, env }); } catch { r = { rc: 127 }; }
          if (r?.rc === 0 || r?.rc === 124) continue; // a timed-out probe is no evidence either way
          if (p.kind === "command") missing.add(p.tool);
          misses.push({ ...p, source: "probe" });
        }
      }
      const fullEnv = { ...process.env, ...env };
      for (const v of Array.isArray(contract.validate) ? contract.validate : []) {
        if (v?.id && typeof v.command === "string") for (const name of unsetEnvVars(v.command, fullEnv)) misses.push({ ids: [v.id], tool: name, kind: "env-var", source: "env" });
      }
      if (io.preflightRun) { // #5753: one collect-only run per pytest command imports its test modules before a builder is spent
        const done = new Set(misses.flatMap((m) => m.ids)), repoHas = repoTracks(files);
        for (const v of contractCommands(contract)) {
          const cmd = done.has(v.id) ? null : collectOnlyCommand(v.command);
          if (!cmd) continue;
          let r;
          try { r = await heavyStep("precheck", () => io.preflightRun({ command: cmd, timeoutMs: 60000, env, cwd: wt })); } catch (e) { r = { rc: 127, output: String(e?.message ?? e) }; }
          const miss = collectImportMiss(r, { repoHas });
          if (miss) misses.push({ ids: [v.id], ...miss, source: "collect" });
        }
      }
      if (io.preflightRun) {
        const skipIds = [...new Set(misses.flatMap((m) => m.ids))];
        const run = (a) => heavyStep("precheck", () => io.preflightRun({ ...a, cwd: wt }));
        const r = await runPreflight({ contract, run, git, env, skipIds, now, ...knownToContract(contract, files) });
        misses.push(...r.misses);
        if (r.skipped.length) T.anomalies.push(`Validate preflight run budget spent; ${r.skipped.join(", ")} not run on base`);
        if (r.reverted.length) T.anomalies.push(`Validate preflight reverted ${r.reverted.length} path(s) its runs changed: ${r.reverted.slice(0, 5).join(", ")}`);
      }
      return misses;
    }
    /**
     * The frozen contract posted by an earlier run of this issue, verified against its hash; null when absent. `humanAfter`
     * (#4265): a trusted comment that the engine did not post came after it.
     */
    async function readFrozenContract() {
      let out = "";
      try { out = String(await ghc(["api", "--paginate", `repos/${repo}/issues/${issue}/comments`, "--jq", ".[] | {body, author_association, user: {type: .user.type, login: .user.login}}"])); } catch { return null; }
      let found = null;
      const amendLog = [], rewritePosted = []; // #4899: trusted FORGE:AMENDMENT payloads in order, bound to a contract hash
      for (const l of out.split("\n")) {
        let c; try { c = JSON.parse(l); } catch { continue; }
        if (!isTrustedComment(c)) continue;
        const b = String(c?.body ?? "");
        const am = parseAmendmentsComment(b);
        if (am) amendLog.push(am);
        if (b.includes("rewrite-validate")) rewritePosted.push(b); // #5920: audit comments already posted
        if (!b.startsWith("<!-- FORGE:CONTRACT -->")) { if (found && b.trim() && !b.trimStart().startsWith("<!-- FORGE:")) found.humanAfter = true; continue; }
        const fc = parseContractComment(b);
        if (fc && contractHash(fc.text) === fc.hash) found = { ...fc, humanAfter: false };
      }
      if (found) {
        const seen = new Set(); found.amendments = []; found.rewritePosted = rewritePosted;
        for (const st of amendLog) if (st.contract === found.hash) for (const a of st.amendments) { const k = JSON.stringify(a); if (!seen.has(k)) { seen.add(k); found.amendments.push(a); } }
      }
      return found;
    }

    /**
     * #6206: cheap deterministic checks before the first builder/plan session. Returns a finished lane result when the lane is doomed (the issue, the
     * base or the environment cannot succeed as things stand), else null. Every outcome is one ADMIT_PROBE telemetry event with builder_spend_usd 0.
     * `o.admitProbe: false` turns it off. Seams that are absent (no required-check read, no login probe, no run seam) skip their step.
     */
    async function admitProbe(frozenNow) {
      if (o.admitProbe === false) return null;
      const t0a = now(), trustedC = (c) => c?.__mine === true || isTrustedIssueComment(c);
      const rec = async (r) => { const e = admitEvent({ ...r, ms: now() - t0a }); ev(e); try { await emit(e); } catch { /* telemetry is best effort */ } };
      let head = ""; try { head = String(await git(["rev-parse", base])).trim(); } catch { /* unreadable base: the base steps fail open */ }
      if (!recover) { // 4. failure fingerprint: parked before on this base head and this input
        const input = inputOf({ iss, comments: allComments(), trusted: trustedC, engineVersion: ENGINE_VERSION });
        const hit = fingerprintStop({ comments: allComments(), base: head, input, trusted: trustedC });
        if (hit) {
          await rec({ outcome: "fingerprint_stop", code: OUTCOME_CODES.FAILURE_REPEATED, detail: `${hit.code} ${hit.sig}` });
          T.decisions.push(`Admit probe: ${stopReason(hit)}`);
          return await needsHuman(`Admit probe (#6206): ${stopReason(hit)}.`, OUTCOME_CODES.FAILURE_REPEATED);
        }
      }
      if (head && lane && base === `origin/${lane}` && repo && io.baseRequiredChecks) { // 1. base health
        let required = [], rows = null;
        try { required = (await io.baseRequiredChecks(lane)) ?? []; } catch { /* unreadable: no evidence */ }
        if (required.length) { try { rows = await fetchBaseChecks({ gh: ghc, repo, sha: head }); } catch { rows = null; } }
        let prs = null; // #6462: a required check with no base-head run (PR-only workflow) is judged from recent PRs
        if (rows && required.some((n) => !rows.some((r) => r?.name === n))) { try { prs = await fetchRecentPrChecks({ gh: ghc, repo, lane }); } catch { prs = null; } }
        if (rows) {
          const cs = allComments().filter(trustedC);
          const contractText = cs.filter((c) => String(c?.body ?? "").startsWith("<!-- FORGE:CONTRACT -->")).map((c) => parseContractComment(String(c.body))?.text ?? "").pop() ?? "";
          const h = baseHealth({ checks: rows, required, prs, issue: { text: `${iss?.title ?? ""}\n${iss?.body ?? ""}`, contractText, labels: iss?.labels ?? [], linkedBaseRed: cs.some((c) => /<!--\s*FORGE:BASE_RED\b/.test(String(c?.body ?? ""))) } }); // #6232: whole-token name, contract files, label or link
          if (h.red) {
            const key = `base.red ${base}@${head.slice(0, 12)}`;
            if (!hasAdmitComment(allComments(), key)) { try { await post("FORGE:ADMIT_PROBE", baseRedComment({ base, sha: head, failing: h.failing })); } catch (e) { T.anomalies.push(`Admit probe comment not posted: ${String(e?.message ?? e).slice(0, 160)}`); } }
            const detail = `base ${base} is red on required check(s) ${h.failing.map((f) => `${f.name}${f.url ? ` (${f.url})` : ""}`).join(", ")}, which this issue does not touch; deferred before any builder session`;
            if (flowLane) { const sw = flowLane.switchTo("base_red", detail); if (sw) ev(sw); } // #6724
            await rec({ outcome: "base_red", code: OUTCOME_CODES.BASE_RED, detail, checks: h.failing.map((f) => ({ name: f.name, url: f.url })) });
            T.decisions.push(`Admit probe: ${detail}`);
            return await finish("deferred", detail, { code: OUTCOME_CODES.BASE_RED, retryInSeconds: 900 }, OUTCOME_CODES.BASE_RED);
          }
        }
      }
      if (io.claudeAuthProbe && !smartRotator && !sandboxCred) { // 2. environment: the claude login answers (`claude auth status`, no model call)
        let a = null; try { a = await io.claudeAuthProbe({ env: { ...(io.env ?? process.env) } }); } catch { /* no verdict */ } // #6233: the lane's own env (CLAUDE_CONFIG_DIR, API key)
        if (a?.warning) T.anomalies.push(`Admit probe: ${a.warning}`); // unknown verdict: fail open, record it
        if (a && a.ok === false) {
          const detail = "claude CLI login does not answer (expired or invalid); deferred before any builder session until the login is fixed";
          await rec({ outcome: "env_auth", code: OUTCOME_CODES.BACKEND_AUTH, detail });
          return await finish("deferred", detail, { code: OUTCOME_CODES.BACKEND_AUTH, retryInSeconds: AUTH_RETRY_SECONDS }, OUTCOME_CODES.BACKEND_AUTH);
        }
      }
      if (frozenNow && o.placement?.where !== "remote" && (io.probeCommand || io.preflightRun)) { // 3. contract dry-run of the reused frozen contract (a fresh lane has none yet; a remote one runs its own preflight below)
        const w = Math.max(0, Number(contextWaitSeconds) || 0) * 1000;
        let misses = await preflightValidates(frozenNow).catch(() => []);
        if (misses.length && !depsDone) { await within(depsP, w); misses = await preflightValidates(frozenNow).catch(() => []); } // dependencies may provide the tool
        const dep = await depOwnerOf(), dr = classifyDryRun({ misses, owned: (t) => t === "forgedock" || dep.owner(t) !== null || hasRecipe(t) });
        if (dr.docker.length) {
          T.decisions.push(`FORGE:DECISION: validate ${dr.docker.join(", ")} needs Docker, which this placement lacks; it is deferred to CI instead of parking the lane later (admit probe)`);
          await rec({ outcome: "contract_docker_deferred", code: OUTCOME_CODES.ENV_CAPABILITY_DOCKER, detail: `validate ${dr.docker.join(", ")} deferred to CI`, checks: dr.docker.map((id) => ({ name: id })) });
        }
        if (dr.tools.length) {
          const detail = `the frozen contract's validate ${dr.ids.join(", ")} needs ${dr.tools.join(", ")}, which this placement lacks (probed on the base tree); the lane ends before any builder session and is re-placed or recovered`;
          await rec({ outcome: "contract_tool_missing", code: OUTCOME_CODES.ENV_TOOL_MISSING, detail, checks: dr.tools.map((t) => ({ name: t })) });
          return await needsHuman(`Admit probe (#6206): ${detail}.`, OUTCOME_CODES.ENV_TOOL_MISSING);
        }
      }
      await rec({ outcome: "admitted" });
      return null;
    }
    const isSplit = (iss.labels ?? []).some((l) => (l?.name ?? l) === SPLIT_LABEL);
    /**
     * #4211: the refactor:split step. One tool-less grouping call over the symbol index (none for a chained plan), the
     * codemod move and its deterministic proof (bin/lean/refactor.mjs). A rerun on a branch that already holds the move
     * re-verifies it instead. Returns {done} (needs-human, worktree left at its start commit) or the split result with a
     * synthetic location-only contract for the renderers.
     */
    async function splitStep() {
      await label("building");
      const mod = o.refactorModule ?? (await import("./refactor.mjs"));
      const body = String(iss.body ?? "");
      const precheckList = Array.isArray(o.precheck?.commands) ? o.precheck.commands : [];
      let r;
      if (hasCommits) {
        const target = mod.parseSplitTarget(body) ?? mod.parseSplitPlan(body)?.target, testCmd = mod.parseTestCmd(body, precheckList);
        r = target && testCmd ? await heavyStep("split", () => mod.reverifySplit({ wt, base, target, testCmd, runTmp, git })) : { ok: false, code: OUTCOME_CODES.SPLIT_PLAN_INVALID, reason: "rerun of a split branch without a target or test command in the issue" };
        if (r.ok) {
          r = { ...r, target, testCmd, package: null, modules: {}, rest: null, grouped: false };
          T.anomalies.push("Rerun of a split branch: the existing move was re-verified; a chained remainder is not recomputed");
        }
      } else {
        let slot = await heavyAcquire("split"); // the grouper's LLM call gives the slot back while it runs (#4169)
        try {
          r = await mod.runSplitStep({ wt, base, issue, issueBody: body, precheckCommands: precheckList, runTmp, git, ...(o.splitMaxLines ? { maxLines: o.splitMaxLines } : {}),
            callGrouper: async (prompt, { cwd } = {}) => {
              try { slot?.release?.(); } catch { /* fail-open */ }
              slot = null;
              try {
                await renew();
                const rr = await callRunner({ role: "grouper", issue, cwd: cwd ?? runTmp ?? wt, model: reviewerModel, resume: null, system: GROUPING_SYSTEM, prompt, noTools: true, apiEligible: true });
                await renew();
                await attempt("group", 1, rr, null, "plan");
                return rr?.text ?? "";
              } finally { slot = await heavyAcquire("split"); }
            } });
        } finally { try { slot?.release?.(); } catch { /* fail-open */ } }
      }
      ev({ event: "SPLIT", ok: r.ok, code: r.code ?? null, grouped: Boolean(r.grouped), modules: Object.keys(r.modules ?? {}).length, rest: Object.keys(r.rest ?? {}).length });
      if (!r.ok) {
        T.validate = ["SPLIT REFUSED", r.code]; T.plan = "skipped"; T.implement = "none (worktree reset)"; T.review = "skipped"; T.pr = "none"; T.merge = "n/a";
        return { done: await needsHuman(`refactor:split refused (${r.code}); nothing was pushed:\n${r.reason}`, r.code) };
      }
      const moved = await changedFiles();
      const contract = { requirements: [], deliverables: moved.map((path, i) => ({ id: `D${i + 1}`, path, change: "location-only: moved verbatim or re-export shim", requirements: [] })), preserve: [], validate: [] };
      const mods = Object.entries(r.modules ?? {});
      try {
        await post("FORGE:SPLIT", `## refactor:split\n**Target:** \`${r.target}\`\n**Package:** \`${r.package ?? "(rerun)"}\`\n**Modules:** ${mods.map(([m, l]) => `\`${m}\` (${l.length})`).join(", ") || "n/a"}\n**Plan:** ${r.grouped ? "one grouping call over the symbol index" : "no LLM call"}\n**Remaining:** ${Object.keys(r.rest ?? {}).length} module(s)\n\n\`\`\`json\n${JSON.stringify(r.verify ?? {})}\n\`\`\``);
      } catch { /* best effort */ }
      T.validate = ["CONFIRMED", `refactor:split \`${r.target}\``];
      T.decisions.push(`refactor:split: ${r.grouped ? "one grouping call" : "no LLM call"}, ${mods.length} module(s) into ${r.package ?? "(rerun)"}, refactor-verify ok${r.rest ? `, ${Object.keys(r.rest).length} module(s) chained` : ""}`);
      T.implement = [`${moved.length} file(s)`, branch];
      sessionId = null;
      return { ...r, contract };
    }
    /** #4694: the engine appends guard-derived H preserve rows from the local index (one file read; the same contract when none apply). */
    const historyRows = (c) => { const w = withHistoryRows(c, { repo, issue }); const n = (w.preserve ?? []).length - (c.preserve ?? []).length; if (w !== c && n > 0) T.decisions.push(`History preserve rows: ${w.preserve.filter((p) => p.source === "guard").map((p) => p.id).join(", ")} from guards (#4694)`); return w; };
    /** #5804: paths that place the change: the issue's named paths, then the frozen deliverables once they exist */
    const toolFiles = () => [...namedPaths(iss?.body ?? ""), ...(frozen?.deliverables ?? []).map((d) => d?.path)].filter(Boolean);
    let priorAmendments = []; // #4899: accepted amendments recovered with the frozen contract
    const pendingPits = []; // #4375: rework rounds whose gate has not passed again yet
    async function notePitfall(trigger, text) {
      const pit = io.pitfalls ? pendingPitfall(trigger, text) : null;
      if (pit) { try { pit.before = String(await git(["rev-parse", "HEAD"])).trim(); pendingPits.push(pit); } catch { /* best effort */ } }
    }
    /** #6208: one gate verdict into the block-rate ledger (observational; never throws). */
    const gateRec = (gate, outcome, truePositive = null) => { try { recordGateVerdict({ gate, outcome, truePositive, issue, at: now() }); } catch { /* the ledger is a cache */ } };
    /** #4375: the gate of `triggers` (all when none) passed: record its pending rework rounds as pitfalls. Never fails a run. */
    async function gatePassed(...triggers) {
      for (const pit of pendingPits.filter((x) => !triggers.length || triggers.includes(x.trigger))) {
        pendingPits.splice(pendingPits.indexOf(pit), 1);
        try {
          const changed = String(await git(["diff", "--name-only", `${pit.before}..HEAD`])).split("\n").map((f) => f.trim()).filter(Boolean);
          await io.pitfalls.append(repo, pitfallRecord({ pending: pit, files: changed, run: runId, ts: new Date(now()).toISOString() }));
          ev({ event: "PITFALL_RECORDED", trigger: pit.trigger, sig: pit.sig });
        } catch { /* the ledger is a cache */ }
      }
    }
    /** #4394: a failed validate round on the mid tier moves this fix round and every later builder call to the top model. */
    async function escalateOn(trigger) {
      if (!shouldEscalate(route, escalated, trigger)) return;
      escalated = true;
      const rec = { event: "BUILDER_ESCALATED", from: route.model, to: builderModel ?? "default", trigger };
      ev(rec); await emit(rec);
      T.decisions.push(`Builder escalated from ${route.model} to the top model after a failed ${trigger} round`);
    }
    /**
     * #4363: one fix round. Mechanical failures (and a conformance/review FAIL citing file:line) run in a fresh session on
     * the fix model with a narrow prompt; one resume of the build session follows when it made no commit. Else: a resume.
     */
    function fixRound(...a) { stageRep?.note(fixReason(a[3], a[2])); return phaseLedger.during("fix", () => fixRoundRaw(...a)); } // #5649: fix rounds are their own ledger phase
    // #5728: a context-ceiling restart of a fix resume carries the failure list (no diff), not the full build prompt
    const fixResumeRestart = (task) => () => fixSessionPrompt({ task, stat: "", base, contract: frozen, title: iss?.title ?? "", summary: issueSummary(iss?.body), onTruncate: fixTrunc });
    async function fixRoundRaw(kind, task, failures, trigger, failureText = "", narrow = null) { // #5348: `narrow` {files} = the minimal profile (no diff, no lane text)
      await notePitfall(trigger, failureText); await escalateOn(trigger); // #4375: learned once the same gate passes; #4394
      if (!freshFix(kind, failures)) return await builder(++attemptN, task, sessionId ?? null, false, fixResumeRestart(task), { mode: "resume", trigger });
      const before = String(await git(["rev-parse", "HEAD"])).trim();
      const ex = [".", `:!${LEAN_DIR}`], diff = narrow ? "" : String(await git(["diff", `${base}...HEAD`, "--", ...ex]).catch(() => "")), stat = narrow ? "" : String(await git(["diff", "--stat", `${base}...HEAD`, "--", ...ex]).catch(() => ""));
      const prompt = narrow ? narrowFixPrompt({ task, contract: frozen, files: narrow.files, onTruncate: fixTrunc }) : fixSessionPrompt({ task, diff, stat, base, contract: frozen, title: iss?.title ?? "", summary: issueSummary(iss?.body), onTruncate: fixTrunc });
      const r = await builder(++attemptN, prompt, null, false, () => prompt, { model: escalated ? null : fixModel ?? reviewerModel, mode: "fresh", keepSession: true, ...(narrow ? { profile: "narrow" } : {}), trigger });
      if (!sessionId || String(await git(["rev-parse", "HEAD"])).trim() !== before) return r;
      T.decisions.push(`Fresh ${kind} fix session made no commit; builder session resumed once`);
      return await builder(++attemptN, task, sessionId, false, fixResumeRestart(task), { mode: "resume", trigger });
    }
    /** #5348: commit what the engine applied without a model (only the files it wrote); the findings it fixed were named by a detector. */
    async function mechCommit(gate, applied, paths) {
      if (!applied.length) return 0;
      ev({ event: "MECHANICAL_FIX", gate, count: applied.length });
      T.decisions.push(`Mechanical ${gate} fix applied without a model session: ${applied.slice(0, 5).map((x) => x.symbol).join(", ")}`);
      try { await git(["add", "--", ...new Set(paths)]); await git(["commit", "--no-verify", "-m", `fix(forge): ${gate} fix applied by the engine, no model session (#5348)`]); } catch { /* the detector re-run decides */ }
      files = await changedFiles();
      return applied.length;
    }
    /** #5821: lean.api_roles may name `role` (enumerating_fix | duplicate_fix): one toolless API call returns exact search/replace edits for the named files; applied and committed here, any failure leaves the CLI fix round to do it. */
    async function apiEditFix(role, task, paths) {
      if (!o.apiRoles?.includes(role) || !paths.length) return 0;
      try {
        const files = {};
        for (const f of new Set(paths)) files[f] = await io.fs.read(`${wt}/${f}`);
        const rr = await callRunner({ role, issue, cwd: wt, model: reviewerModel, resume: null, system: API_EDIT_SYSTEM, noTools: true, apiEligible: true, apiOnly: true, prompt: apiEditPrompt(task, files) });
        const edits = JSON.parse(/```(?:json)?\s*([\s\S]*?)```/.exec(rr?.text ?? "")?.[1] ?? rr?.text ?? "")?.edits;
        if (!Array.isArray(edits) || !edits.length) return 0;
        const next = { ...files };
        for (const e of edits) { // every edit must hit exactly one occurrence in a shown file, else nothing is written
          const t = next[e?.path];
          if (typeof t !== "string" || typeof e.search !== "string" || !e.search || typeof e.replace !== "string" || t.split(e.search).length !== 2) return 0;
          next[e.path] = t.replace(e.search, () => e.replace);
        }
        const changed = Object.keys(next).filter((f) => next[f] !== files[f]);
        for (const f of changed) await io.fs.write(`${wt}/${f}`, next[f]);
        await attempt("implement", ++attemptN, rr, null, role);
        return await mechCommit(role === "duplicate_fix" ? "duplicate" : "enumerating", changed.map((x) => ({ symbol: x })), changed);
      } catch (e) { if (e?.deferUsageLimit || e?.deferCode) throw e; return 0; }
    }
    const mech = io.mechFix ?? { applyEnumerating, renameDuplicates }; // #5348: a test seam; the engine uses mechfix.mjs
    /** #5480: apply the enumerating edits, then run each edited test; a red or unrunnable one is restored and left to a session. */
    async function enumeratingMech(missing) {
      const r = await mech.applyEnumerating({ missing, cwd: wt });
      if (!r.applied.length) return r;
      const runTest = async (t) => {
        const command = enumeratingTestCommand(t);
        if (!command) return null; // #6660: no known runner (ts/tsx): the detector re-run after the commit is the check
        if (!io.runCommand) return false;
        const x = await io.runCommand({ command, cwd: wt, timeoutMs: 120000, env: laneEnv() }).then((y) => y?.r ?? y).catch(() => null);
        return x?.rc === 0;
      };
      const v = io.mechFix ? r : await verifyApplied({ result: r, cwd: wt, runTest });
      for (const m of v.remaining ?? []) if (m.reason) T.decisions.push(`Mechanical enumerating fallback (#6660): ${m.reason}`);
      return v;
    }
    let dupMech = 0; // #5348: duplicate renames the last dupsResidual() applied
    /** Duplicate-export findings that still need a model: the detector, then the deterministic rename, then the detector again. */
    async function dupsResidual() {
      const found = async () => (await io.duplicateExports({ cwd: wt, base }).catch(() => null)) ?? [];
      let dups = await found();
      dupMech = 0;
      if (dups.length) {
        const m = await mech.renameDuplicates({ dups, cwd: wt, git: (a) => git(a) });
        dupMech = await mechCommit("duplicate", m.applied, m.applied.map((d) => d.path));
        if (dupMech) dups = await found();
      }
      return dups;
    }
    if (planOnly && (adoptPr || isSplit)) return finish("deferred", `plan lane: ${adoptPr ? "an adopted PR" : "a refactor:split"} has nothing to plan ahead`, { code: "plan.unsupported" }); // #5831
    let ciRequired, ciRelease; // required-check lookups, one read per branch: shared by the check-plan write and ciPrecheckPlan
    if (adoptPr) {
      // ---- 3''. #5469 adopt: the PR's diff is the change; no plan and no builder session, a location-only contract for the renderers ----
      { const f = await gateSetup(); if (f) return f; }
      files = await changedFiles();
      frozen = { requirements: [], deliverables: files.map((path, i) => ({ id: `D${i + 1}`, path, change: `adopted from PR #${adoptPr.number}: reviewed as built`, requirements: [] })), preserve: [], validate: [] };
      hash = contractHash(contractJson(frozen)); postContractHash = hash;
      T.decisions.push(`Adopted PR #${adoptPr.number}: ${files.length} changed file(s) go to review as built`);
    } else if (isSplit) {
      // ---- 3'. refactor:split (#4211): deterministic move + proof replaces the builder; no builder session exists ----
      { const f = await gateSetup(); if (f) return f; } // #5434
      split = await splitStep();
      if (split.done) return split.done;
      frozen = split.contract; hash = contractHash(contractJson(frozen));
      files = await changedFiles();
    } else {
      if (resumed || recover || stackPlanned) { // #5811: (#5831: a build lane handed a plan reuses its contract too) a recovery with no branch to resume (it ended before its first commit) still reuses the frozen contract
        const fc = await readFrozenContract();
        if (fc) {
          // #4265: a contract planned from an older issue scope is stale: re-plan and freeze a new one instead of judging against it
          await refreshIssue("rerun contract check");
          const gone = (Array.isArray(fc.contract?.requirements) ? fc.contract.requirements : []).filter((r) => r?.disposition === "deliver" && !inIssue(r.quote, issueText)).map((r) => r.id);
          let stale = reuseStale({ fc, scopeHash, lane, resumed: Boolean(resumed || stackPlanned), gone });
          if (!stale && stackPlanned) { // #5831: the plan's base must still be on the lane and the dependency's merged diff must not touch a deliverable path
            const ancestor = await git(["merge-base", "--is-ancestor", stackPlanned.baseSha, base]).then(() => true, () => false);
            const changedPaths = ancestor ? String(await git(["diff", "--name-only", `${stackPlanned.baseSha}..${base}`]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean) : [];
            stale = planStale({ planned: stackPlanned, contractHash: fc.hash, ancestor, changedPaths, deliverablePaths: (fc.contract?.deliverables ?? []).map((d) => d?.path).filter(Boolean) });
          }
          if (stale) {
            ev({ event: "CONTRACT_STALE", hash: fc.hash, scope: fc.scope, now: scopeHash, base: fc.base, lane, reason: stale });
            T.decisions.push(`Rerun: frozen contract ${fc.hash} is stale (${stale}); re-planning`);
          } else {
            frozen = fc.contract; hash = fc.hash; priorAmendments = fc.amendments ?? []; T.decisions.push(`Rerun: frozen contract ${hash} recovered from the issue`);
            postContractHash = hash; ev({ event: "CONTRACT_REUSED", hash, recover: recover?.code ?? null, resumed: Boolean(resumed) }); // #5811: no pre-contract session; routing is next
            freezeTracked = (await depOwnerOf()).files;
            const rw = freezeRewrites(structuredClone(frozen)); // #5920: the freeze-time rewrites (validate.recipes, venv, CI env) apply to a reused contract too; only commands are adopted
            const swaps = [];
            const swap = (id, o, n) => { if (o && typeof o.command === "string" && typeof n?.command === "string" && n.command !== o.command) { swaps.push({ id, from: o.command, to: n.command }); o.command = n.command; } };
            frozen = structuredClone(frozen);
            for (const v of Array.isArray(frozen.validate) ? frozen.validate : []) swap(v?.id, v, (rw.validate ?? []).find((x) => x?.id === v?.id));
            swap("repro_test", frozen.repro_test, rw.repro_test);
            if (swaps.length) { // audit-only comment (no AMENDMENT-STATE, so a later reuse never replays it); the rewrite is deterministic and re-derived each reuse
              const why = `rewrite of frozen contract ${hash} on reuse (#5920)`;
              const body = renderAmendments(swaps.map((x) => ({ kind: "rewrite-validate", target: x.id, why: `${why}: \`${x.from}\` -> \`${x.to}\`` })));
              T.decisions.push(`Reused contract ${hash}: ${swaps.map((x) => x.id).join(", ")} rewritten at reuse`);
              if (!(fc.rewritePosted ?? []).some((c) => c.includes(body))) {
                try { await post("FORGE:AMENDMENT", body); } catch (e) { T.anomalies.push(`FORGE:AMENDMENT comment not posted: ${String(e?.message ?? e).slice(0, 160)}`); }
              }
            }
            const ad = applyRequirementDecisions(frozen, trustedComments); // #5547: a structured operator decision amends the frozen row
            if (ad.applied.length) { frozen = deferChecklessPostDeploy(ad.contract).contract; T.decisions.push(`FORGE:DECISION applied to the frozen contract: ${ad.applied.join(", ")} tracked post-deploy`); }
          }
        }
      }
      if ((resumed || salvagedRef || recover) && ctxCfg.mode !== "off") {
        // #4400: the last run's own records as a bounded digest in the builder prompts; never in issueText (contract quotes)
        const d = buildResumeDigest({ state: priorState, comments: trustedComments, contract: frozen, files: resumed ? await changedFiles().catch(() => []) : [], lane, head: String(await git(["rev-parse", "HEAD"]).catch(() => "")).trim() });
        resumeNote = d.text; carriedPasses = d.passes ?? [];
        if (d.text) {
          ev({ event: "RESUME_DIGEST", bytes: Buffer.byteLength(d.text, "utf8"), files: d.files, validates: d.validates, reason: d.reason });
          T.decisions.push(`Resume digest given to the builder: ${d.files} file(s), ${d.validates} validate result(s)${d.reason ? `, last run ${d.reason}` : ""}`);
        }
      }
      decisionsNote = frozen && (resumed || salvagedRef || recover) ? decisionNote(trustedComments) : ""; // #4901
      if (!frozen) { bindNote = bindingNote(trustedComments); decisionsNote = bindNote; } // #6335: a fresh plan reads the spec and decisions too, not only the issue body
      if (decisionsNote) T.decisions.push("Trusted FORGE:DECISION comment(s) posted after the contract froze are binding notes for the builder");
      if (!route) { // #5810: the provisional tier of the pre-contract sessions; BUILDER_ROUTE may upgrade it after the contract
        preRoute = provisionalRoute({ title: iss.title, labels: iss.labels ?? [], namedFiles: namedPaths(iss.body ?? ""), prior: !!(resumed || salvagedRef || recover), riskPaths, cfg: routingCfg, topModel: builderModel });
        const rec = { event: "BUILDER_PREROUTE", mode: preRoute.mode, class: preRoute.class, tier: preRoute.tier, model: preRoute.model ?? "default", reason: preRoute.reason, risk: preRoute.risk };
        ev(rec); await emit(rec);
        T.decisions.push(`Pre-contract sessions provisionally routed to the ${preRoute.tier} tier (${preRoute.class}: ${preRoute.reason})`);
      }
      if (typeof o.prefilter === "function" && !recover) { // #6529: a sandbox lane runs the pre-filter here, in its first stage, not on the dispatcher; fail-open
        let pf = null; try { pf = await o.prefilter(issue, lane); } catch { pf = null; }
        const v = sandboxVerdict(pf);
        if (v) {
          T.decisions.push(`Pre-filter (first stage): ${v.detail}`);
          if (v.outcome === "needs-human") return await needsHuman(v.detail, OUTCOME_CODES[v.codeKey]);
          return await finish(v.outcome, v.detail, v.outcome === "deferred" ? { code: v.code, retryInSeconds: v.retryInSeconds } : {}, v.code ?? null);
        }
      }
      if (!o.batchId && !recover && !resumed && !adoptPr) { // #6742: an open PR from outside the pipeline that links the issue holds it (a batch lane was already checked by its runner); fail-open
        let claim = null; try { claim = await openClaimingPr({ gh: ghc, repo, issue }); } catch { claim = null; }
        if (claim && o.forceClaim) T.decisions.push(`FORGE:DECISION: forced past open PR #${claim.pr}, which already links #${issue} (${o.forceClaim})`);
        else if (claim && !(await overridden({ gh: ghc, repo, issue, pr: claim.pr }))) {
          T.decisions.push(`${CLAIM_CODE}: open PR #${claim.pr} links #${issue}; not admitted`);
          return await finish("deferred", `${CLAIM_CODE}: open PR #${claim.pr} (not from the pipeline) already links #${issue}; rerun when it closes, or --force "<reason>"`, { code: CLAIM_CODE, retryInSeconds: 600, claimed: { open_pr: claim.pr } }, CLAIM_CODE);
        }
      }
      { // #6206: the admit probe: base health, login, contract dry-run and the failure fingerprint, before any builder or plan session (zero builder spend, no LLM)
        const stop = await admitProbe(frozen);
        if (stop) return stop;
      }
      if (!planOnly) await label("building"); // #5831
      // #4450: the light lane (lean.light mode on, eligible, fresh lane): one builder session, derived contract, or an upgrade
      const waitMs = Math.max(0, Number(contextWaitSeconds) || 0) * 1000, tHot = now();
      await takeHotAreas(namedPaths(iss.body ?? "")); // #5751
      const hotR = await within(hotspotsOf({ paths: namedPaths(iss.body ?? "") }), waitMs); // #5209: churn and hotspot signals for eligibility; #5434: bounded, overlaps the install
      const hotLate = hotR === TIMED_OUT, namedHot = hotLate ? null : hotR;
      setupStep("hotspots", tHot);
      if (hotLate) T.decisions.push(`Hotspots not ready in ${waitMs / 1000}s: light lane skipped, plan starts without hotspot facts`);
      const elig = lightEligibility({ title: iss.title, body: iss.body ?? "", labels: iss.labels ?? [], predictedFiles: namedPaths(iss.body ?? ""), riskPaths, hotspots: namedHot?.files ?? [], cfg: o.light ?? {} });
      ev({ event: "LIGHT_ELIGIBILITY", mode: elig.mode, verdict: elig.verdict, light: elig.light, reasons: elig.reasons, signals: elig.signals });
      lightVerdict = elig.verdict;
      if (elig.mode !== "off") T.decisions.push(`Light lane ${elig.mode}: ${elig.verdict}${elig.reasons.length ? ` (${elig.reasons.map((x) => x.code).join(", ")})` : ""}`);
      // #4451: a light try skips the hotspots and the context pack; an upgrade computes them before the plan call
      const ffSource = fastForwardSource(o.light), ffFresh = !planOnly && ffSource === "investigation" && !frozen && !resumed && !salvagedRef && !recover; // #5426: the text verdict above is only a shadow signal then
      const lightTry = !planOnly && ffSource === "text" && elig.light && !hotLate && !frozen && !resumed && !salvagedRef && !recover;
      // #6768: the thin lane (lean.lane_mode thin) takes a fresh lane that no other path already owns; riskPaths and a host without a command runner stay on the current lane; a remote-placed lane runs thin in its sandbox (#6785)
      const riskNamed = riskPathHits(namedPaths(iss.body ?? ""), riskPaths).length > 0;
      const thinTry = laneMode === "thin" && !planOnly && !frozen && !resumed && !salvagedRef && !recover && !isSplit && !riskNamed && typeof io.runCommand === "function";
      if (laneMode === "thin" && !thinTry) { const why = Object.entries({ plan_only: planOnly, frozen: Boolean(frozen), resumed: Boolean(resumed), salvaged: Boolean(salvagedRef), recover: Boolean(recover), split: isSplit, risk_path: riskNamed, no_command_runner: typeof io.runCommand !== "function" }).filter(([, v]) => v).map(([k]) => k); ev({ event: "THIN_SKIPPED", reasons: why }); T.decisions.push(`Thin lane mode requested: this lane takes the current path (${why.join(", ")})`); }
      if (!lightTry) hotFacts = namedHot; // #4451: a light try still gives its builder no hotspot facts
      enumList = io.enumeratingTests ? ((await within(io.enumeratingTests({ cwd: wt, paths: namedPaths(iss.body ?? "") }), waitMs)) ?? []) : [];
      if (enumList === TIMED_OUT) enumList = [];
      facts = await factsPath([wt, cwd], io.fs?.exists);
      if (!frozen && !resumed && !salvagedRef && siblingDedupeMode(o.siblingDedupe) !== "off") { // #6337: a merged sibling under the same epic with the same scope is not built twice
        const dups = await siblingDuplicates({ repo, io: { gh: ghc }, issue, title: iss.title, body: iss.body ?? "" }).catch(() => []);
        const merged = mergedDuplicate(dups), enforce = siblingDedupeMode(o.siblingDedupe) === "enforce";
        if (dups.length) { ev({ event: "SIBLING_DUP", mode: enforce ? "enforce" : "shadow", duplicates: dups }); T.decisions.push(`Sibling duplicate (${enforce ? "enforce" : "shadow"}): ${dups.map((d) => `#${d.sibling} (${d.state} PR #${d.pr})`).join(", ")}`); }
        if (enforce && merged) {
          try { await ghw(["issue", "close", String(issue), "-R", repo, "--reason", "not planned", "--comment", supersededComment(merged)]); } catch { return await needsHuman(`Superseded by merged sibling #${merged.sibling}: could not close the issue`, OUTCOME_CODES.BUILDER_NO_EVIDENCE); }
          T.plan = "skipped"; T.implement = "skipped"; T.review = "skipped"; T.pr = "none"; T.merge = "n/a";
          return await finish("invalid", `superseded by merged sibling #${merged.sibling}`, {});
        }
      }
      let ctxPack = null, packP = null;
      if (!(frozen || (lightTry && !thinTry))) { // #5434: the plan waits for the pack at most waitMs; a late pack still posts and is read before implement
        const tPack = now(); packP = contextPackStep(); ctxPack = await within(packP, waitMs); setupStep("context_pack", tPack);
        if (ctxPack === TIMED_OUT) { ctxPack = null; T.decisions.push(`Context pack not ready in ${waitMs / 1000}s: the plan starts without it`); }
      }
      if (!frozen) { // #5804: an install that cannot start (tool not found) fails in seconds: read it inside the same waitMs bound (from tHot) before the first session; a longer install keeps overlapping the plan and gateBuild() stops it before implement
        const left = waitMs - (now() - tHot);
        if (!depsDone && left > 0) await within(depsP, left);
        const f = await toolStop(toolFiles()); if (f) return f;
      }
      const planPrompt = (base = builderPlanPrompt) => base(issue, tcOpts()) + uiBuildRule(uiOn = uiOn || uiIssue(iss ?? {}), designConfig) + hotspotPlanNote(hotFacts) + enumeratingPlanNote(enumList) + invariantsPlanNote(vcfg.invariants) + reproPlanNote(reproOn()) + pagePlanNote(pagesConfig) + unrunnableValidateNote(testRunners) + spanPromptBlock(segmentSpans(issueText)) + explorePlanRule(exploreCfg) + (ctxCfg.mode === "on" ? contextPackNote(ctxPack) : "");
      let lightDone = false, lightCommits = false;
      let ffPlan = "full", ffGo = false, lightElig = elig, lightPred = null, ffTriage = null; // #5426: how the plan call runs; ffGo = fast-forward to the light step
      const ffTriageOf = async (raw) => parseTriage(raw, await io.fs.read(`${wt}/${INVESTIGATION_FILE}`).catch(() => ""));
      if (ffFresh && elig.mode === "on" && !thinTry) { // #5426: investigation first; its verdict, predicted files and size pick the depth
        // one plan attempt: investigation, triage and contract in one session; engine.split_plan: true keeps the investigation-only call and a resumed contract step
        const oneCall = splitPlan !== true, ffPrompt = () => (oneCall ? planPrompt(investigationPlanPrompt) : investigationOnlyPrompt(issue, tcOpts()));
        await builder(++attemptN, ffPrompt() + (oneCall ? decisionsNote : ""), null, true, ffPrompt, { trigger: "plan" });
        planned = true; result = await readResult();
        if (["invalid", "already-fixed", "blocked"].includes(result?.status)) ffPlan = "none"; // the shared close/block handling below
        else {
          ffTriage = await ffTriageOf(await io.fs.read(`${wt}/${TRIAGE_FILE}`).catch(() => null));
          const fh = await hotspotsOf({ paths: ffTriage.files });
          lightElig = fastForwardEligibility({ title: iss.title, body: iss.body ?? "", labels: iss.labels ?? [], triage: ffTriage, textFiles: namedPaths(iss.body ?? ""), riskPaths, hotspots: fh?.files ?? [], cfg: o.light ?? {} });
          ev(fastForwardEvent(lightElig, ffTriage));
          T.decisions.push(`Investigation decides depth: ${lightElig.verdict}${lightElig.reasons.length ? ` (${lightElig.reasons.map((x) => x.code).join(", ")})` : ""}`);
          ffGo = lightElig.light; lightPred = ffTriage.files; hotFacts = fh ?? hotFacts;
          if (!ffGo) ffPlan = oneCall ? "none" : "contract"; // one call: the contract is already written in this session
        }
      }
      let thinFell = false; // #6768: the thin step left a committed build but no oracle (or an upgrade reason): the light step below judges it, as for a light lane
      if (thinTry) {
        { const f = await gateBuild(toolFiles()); if (f) return f; }
        liveKeys = ["implementation"]; stage = "implement"; phaseLedger.enter("implement");
        thinTried = true;
        if (parseProbesMode(o.verify?.probes) !== "off") { ev({ event: "THIN_CONFLICT", with: "verify.probes", mode: o.verify.probes }); T.anomalies.push("verify.probes and lean.lane_mode thin are both on: this thin lane is gated by its own independent probes; verify.probes applies only if the lane falls back to the current gates"); }
        const authorTrusted = isTrustedActor({ association: await issueAssociation(ghc, repo, issue), type: iss.author?.is_bot ? "Bot" : "User", login: iss.author?.login }); // #6756: the tester reads the issue text only for a trusted author
        const tmpRoot = o.placement?.where === "remote" ? `${wt}/${LEAN_DIR}/thin` : (runTmp ?? process.env.TMPDIR ?? "/tmp"), baseDir = `${tmpRoot}/thin-base-${issue}`, probeDir = `${tmpRoot}/thin-probes-${issue}`;
        const probeMs = thinCfg.probeTimeoutS * 1000;
        const issueHash = createHash("sha256").update(`${iss.title ?? ""}\n${iss.body ?? ""}`).digest("hex").slice(0, 12); // #6776: ties the FORGE:THIN_PROBES artifact to the issue text it was written for
        const probeCode = new Map(); // #6790: the probe text the tester wrote (or the artifact restored), held in memory: the merge-gating script on disk is never trusted over it
        const helperCode = new Map(), probeKeep = new Set(["manifest.json"]); // #6796: the helper files the tester left beside its scripts, held like probeCode; probeKeep: names probeSeal restores itself
        const probeSeal = async (m) => { // a remote lane keeps probeDir inside the builder's worktree, so the builder could rewrite a probe: compare the on-disk script with the held copy and put the held copy back
          const want = probeCode.get(m.id) ?? (typeof m.code === "string" ? m.code : null);
          if (want == null) return;
          const path = `${probeDir}/${m.file}`;
          let have = null; try { have = String(await io.fs.read(path)); } catch { have = null; }
          if (have === want) return;
          try { await io.fs.rm?.(path); } catch { /* a missing rm seam: the write below still replaces the content */ } // a symlink in its place is removed first, so the write cannot land on a repo file
          await io.fs.write(path, want);
          ev({ event: "THIN_PROBE_TAMPERED", probe: m.id, missing: have === null });
          T.anomalies.push(`Thin lane: the probe script for ${m.id} ${have === null ? "was missing" : "differed from the tester's copy"} on disk; the tester's copy was restored before it ran`);
        };
        const probeRun = ({ where, entries }) => phaseLedger.during("thin_probe", async () => { // sequential: a probe is one script; the lane's own heavy slots stay free for the builder
          const out = {};
          try { for (const f of await sealProbeDir({ fs: io.fs, dir: probeDir, held: helperCode, keep: probeKeep })) { ev({ event: "THIN_PROBE_TAMPERED", probe: f.file, missing: f.missing, extra: f.extra }); T.anomalies.push(`Thin lane: ${f.file} under the probe directory ${f.extra ? "was not the tester's" : f.missing ? "was missing" : "differed from the tester's copy"}; the tester's state was restored before the probes ran`); } } catch (e) { for (const m of entries) out[m.id] = { rc: 127, output: `probe directory restore failed: ${String(e?.message ?? e)}` }; return out; }
          for (const m of entries) {
            if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(m.file)) { out[m.id] = { rc: 127, output: `unsafe probe file name ${JSON.stringify(m.file)}` }; continue; }
            try { await probeSeal(m); } catch (e) { out[m.id] = { rc: 127, output: `probe integrity restore failed: ${String(e?.message ?? e)}` }; continue; }
            let r; try { r = await io.runCommand({ command: probeCommand({ file: m.file, dir: probeDir }), cwd: where === "base" ? baseDir : wt, timeoutMs: probeMs, env: laneEnv() }); } catch (e) { r = { rc: 127, output: String(e?.message ?? e) }; }
            const rc = Number.isInteger(r?.rc) ? r.rc : 1;
            out[m.id] = { rc, output: String(r?.output ?? ""), timedOut: rc === 124 || r?.timedOut === true };
          }
          return out;
        });
        const checkRun = () => phaseLedger.during("thin_probe", async () => { // the repo's declared checks; a check that is red on the base too is not charged (guardRed all:true, #6694)
          const changed = (await changedFiles()).filter((f) => !f.startsWith(".forge-lean/"));
          let aff = []; try { aff = affectedCommands({ cwd: wt, changed, covered: learnedCommands }).commands; } catch { aff = []; }
          const commands = mergeChecks(vcfg.invariants ?? [], [...learnedCommands, ...aff]).commands;
          if (!commands.length) return { ran: 0, failing: [] };
          const runs = await runLightTests({ commands, parallelism: Number(verifyParallelism()) || 1, now, timeoutMs: vcfg.precheckTimeoutSeconds * 1000, acquire: () => heavyAcquire("precheck"),
            run: ({ command, timeoutMs, workers }) => { const env = laneEnv(); return io.runCommand({ command, cwd: wt, timeoutMs, env: env.FORGE_HOST_PARALLELISM ? { ...env, FORGE_HOST_PARALLELISM: String(workers) } : env }); } });
          let failing = runs.filter((x) => x.rc !== 0);
          if (failing.length) { // #6933: a red declared check runs once more on the same head before it is charged: one that passes now is a flake, not the change's
            const again = await runLightTests({ commands: failing.map((f) => f.command), parallelism: Number(verifyParallelism()) || 1, now, timeoutMs: vcfg.precheckTimeoutSeconds * 1000, acquire: () => heavyAcquire("precheck"),
              run: ({ command, timeoutMs, workers }) => { const env = laneEnv(); return io.runCommand({ command, cwd: wt, timeoutMs, env: env.FORGE_HOST_PARALLELISM ? { ...env, FORGE_HOST_PARALLELISM: String(workers) } : env }); } });
            const flaky = failing.filter((f) => again.some((a) => a.command === f.command && a.rc === 0));
            if (flaky.length) { ev({ event: "THIN_CHECK_FLAKY", commands: flaky.map((f) => f.command) }); failing = failing.filter((f) => !flaky.includes(f)); }
          }
          if (failing.length) {
            const pre = [];
            const g = await guardRed(failing.map((f) => ({ ...f, log: f.output })), { all: true, onPreexisting: (x) => pre.push(...x) });
            if (g && g !== "bypass") throw Object.assign(new Error("thin lane ended: the base is red"), { thinEnd: g });
            failing = failing.filter((f) => !pre.some((x) => x.command === f.command));
          }
          return { ran: commands.length, failing };
        });
        const sessionHead = async () => String(await git(["rev-parse", "HEAD"]).catch(() => "")).trim();
        const trustedC = (c) => c?.__mine === true || isTrustedIssueComment(c);
        const issueTrusted = trustedIssueText({ title: iss.title, body: iss.body ?? "", authorTrusted, comments: trustedComments, trusted: (c) => !/<!--\s*FORGE:/.test(String(c?.body ?? "")) });
        const adjDir = `${tmpRoot}/thin-adj-${issue}`;
        thinAdjudicate = async ({ probe, code, output, reason, kind = "probe", strict = false }) => { // #6769: one fresh session per dispute; it sees the issue text, the probe and the builder's reason, no tools and no tree
          if (!issueTrusted.ok) return null; // #6756: no trusted issue text, no ruling
          const t0a = now();
          await io.fs.write(`${adjDir}/ADJUDICATOR_SCRATCH.txt`, "empty scratch folder: the adjudicator reads nothing from the repository\n");
          const rr = await callRunner({ role: "adjudicator", issue, cwd: adjDir, model: thinCfg.testerModel ?? reviewerModel, resume: null, noTools: true, system: "You are a neutral adjudicator of one acceptance probe. Reply in one line.", idleMs: Math.round(cliIdleMinutes * 60000), maxMs: Math.round(cliMaxMinutes * 60000),
            prompt: adjudicatePrompt({ issueText: issueTrusted.text, probe, code, output, reason, kind, strict, changed: kind === "check" ? (await changedFiles().catch(() => [])).filter((f) => !f.startsWith(".forge-lean/")) : [] }) });
          await attempt("tester", ++attemptN, { ...rr, sessionId: null }, null, "thin_tester"); // the adjudicator is an independent session like the tester: same phase and trigger
          const usd = Number(rr?.costUsd); thinTesterUsd += Number.isFinite(usd) ? usd : 0; thinTesterMs += Number(rr?.durationMs) || (now() - t0a);
          return parseRuling(rr?.text);
        };
        thinPersist = async (snap) => { // #6769: the FORGE:THIN_PROBES artifact: edited in place, one comment per part; best effort
          if (snap) thinSnap = { ...thinSnap, ...snap };
          if (!thinSnap) return;
          if (thinState?.kept) thinSnap = { ...thinSnap, kept: thinState.kept.map((m) => m.id) }; // the keep list is a copy: a merge-gate ruling can drop a probe after the snapshot
          const parts = renderThinArtifactParts({ base, ...thinSnap, issueHash, ...(thinGatedHash ? { gated: thinGatedHash } : {}) });
          const mine = allComments().filter((c) => /^\s*<!--\s*FORGE:THIN_PROBES\b/.test(String(c?.body ?? "")) && trustedC(c));
          for (let i = 0; i < parts.length; i++) {
            const body = capComment(parts[i]);
            const prior = mine.find((c) => (c.__part ?? (/part=(\d+)\//.exec(String(c.body))?.[1] ?? "1")) == String(i + 1) && commentId(c));
            const id = prior ? commentId(prior) : null;
            if (id) { try { await ghw(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${id}`, "-f", `body=${body}`]); prior.body = body; if (i === 0) thinArtifactUrl = prior.url ?? thinArtifactUrl; continue; } catch { /* deleted or not ours: a new comment */ } }
            const out = String(await ghw(["issue", "comment", String(issue), "-R", repo, "--body", body])).trim();
            const url = /https?:\/\/\S+/.exec(out)?.[0] ?? null;
            localPosts.push({ body, url, __mine: true, __part: String(i + 1) });
            if (i === 0 && url) thinArtifactUrl = url;
          }
        };
        const buildText = thinBuildPrompt(issue, tcOpts()) + invariantsBuildRule(vcfg.invariants) + (ctxCfg.mode === "on" ? contextPackNote(ctxPack) : "");
        let tr;
        try {
          tr = await runThinStep({ ev, testerModel: thinCfg.testerModel ?? reviewerModel,
            restore: async () => { // #6769: a relaunched lane rebuilds its probes from the FORGE:THIN_PROBES comment of the earlier run and never reruns the tester
              const art = readThinArtifact(allComments(), { trusted: trustedC }); // a probe is executed code: only a trusted author's comment counts
              if (!art?.probes?.length) return null;
              if (art.issue !== issueHash) { ev({ event: "THIN_RESTORE_DISCARDED", reason: "issue_text_changed", artifact_issue: art.issue ?? null, issue: issueHash }); T.decisions.push("Thin lane: the FORGE:THIN_PROBES artifact was written for different issue text (or carries no issue hash); it is discarded and the tester runs again"); return null; } // #6776
              for (const m of art.probes) if (/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(m.file)) { probeKeep.add(m.file); probeCode.set(m.id, m.code ?? ""); await io.fs.write(`${probeDir}/${m.file}`, m.code ?? ""); }
              T.decisions.push(`Thin lane: ${art.probes.length} probe(s) restored from the FORGE:THIN_PROBES comment; the tester was not run again`);
              return art;
            },
            adjudicate: thinAdjudicate, persist: thinPersist,
            tester: async () => {
              const ti = issueTrusted; // engine comments carry the builder's side of the story: filtered out above
              if (!ti.ok) return { manifest: [], code: {}, note: "untrusted_author" };
              const t0t = now();
              const prepared = await prepareEnv({ git, baseRef: base, baseDir, prepareDeps: io.deps?.prepare ? (d) => io.deps.prepare({ wt: d, repoKey: depcacheNamespace({ repo, fallback: repoKey(cwd) }), env: toolchain?.env ?? undefined }) : null });
              if (!prepared.ok) throw new Error(`the base tree could not be prepared (${prepared.code}): ${prepared.error}`);
              const rr = await callRunner({ role: "tester", issue, cwd: baseDir, model: thinCfg.testerModel ?? reviewerModel, resume: null, system: THIN_TESTER_SYSTEM, idleMs: Math.round(cliIdleMinutes * 60000), maxMs: Math.round(cliMaxMinutes * 60000),
                prompt: testerPrompt({ issueText: ti.text, treeDir: baseDir, probeDir, envNote: "Dependencies are installed in the tree. Run probes with the repository's own toolchain.", probeTimeoutS: thinCfg.probeTimeoutS }) });
              await attempt("tester", ++attemptN, { ...rr, sessionId: null }, null, "thin_tester"); // sessionId null: the tester is not a builder session
              const usd = Number(rr?.costUsd); thinTesterUsd += Number.isFinite(usd) ? usd : 0; thinTesterMs += Number(rr?.durationMs) || (now() - t0t);
              let manifest = []; try { manifest = JSON.parse(await io.fs.read(`${probeDir}/manifest.json`)); } catch { manifest = []; }
              const code = {};
              for (const m of parseManifest(manifest)) { if (/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(m.file)) { try { code[m.id] = String(await io.fs.read(`${probeDir}/${m.file}`)); probeCode.set(m.id, code[m.id]); } catch { /* the keep filter drops a probe that is not there */ } } }
              for (const m of parseManifest(manifest)) probeKeep.add(m.file);
              for (const [n, t] of await snapshotProbeDir({ fs: io.fs, dir: probeDir, keep: probeKeep })) helperCode.set(n, t);
              return { manifest, code, costUsd: Number.isFinite(usd) ? usd : 0, ms: Number(rr?.durationMs) || (now() - t0t) };
            },
            build: () => builder(++attemptN, buildText, null, true, () => buildText, { trigger: "build", noCeiling: true, noTurnBudget: true }),
            afterBuild: async () => {
              result = (await readResult()) ?? result; await checkpoint("thin build");
              if (!(await changedFiles()).length) return { ok: false, reason: "no_commit" };
              return result?.status === "fixed" ? { ok: true } : { ok: false, reason: "not_fixed" };
            },
            runProbes: probeRun, runChecks: checkRun, head: sessionHead, checkpoint: () => checkpoint("thin probe round"),
            resume: (prompt) => phaseLedger.during("thin_probe", () => builder(++attemptN, sessionId ? prompt : `${buildText}\n\n${prompt}`, sessionId, false, () => `${buildText}\n\n${prompt}`, { mode: "resume", trigger: "thin_probe", noCeiling: true, noTurnBudget: true })),
            dispose: async () => { await git(["worktree", "remove", "--force", baseDir]).catch(() => {}); } });
        } catch (e) { if (e?.thinEnd) return e.thinEnd; throw e; }
        thinKept = tr.kept?.length ?? 0; thinRounds = tr.rounds ?? null; thinStop = tr.stop ?? null;
        thinDisputes = Object.keys(tr.probeState?.disputeLog ?? {}).length;
        let fallback = tr.fallback ?? null;
        if (!fallback && tr.stop === "no_ruling") { // #6769: a dispute the adjudicator gave no parseable ruling on is neither dropped nor sent back: a human decides
          return await needsHuman(`The thin lane's builder disputed ${tr.unruled.join(", ")} and the adjudicator gave no parseable ruling; nothing merged. The branch holds the builder's work:\n${tr.unruled.map((id) => tr.probeState.checkDisputeLog?.[id] != null ? `- declared check ${id}: ${String(tr.probeState.checkDisputeLog[id]).split("\n")[0].slice(0, 200)}` : `- probe ${id}: ${String(tr.probeState.disputeLog[id] ?? "").split("\n")[0].slice(0, 200)}`).join("\n")}`, OUTCOME_CODES.THIN_DISPUTED);
        }
        if (!fallback && tr.stop !== "no_ruling" && (tr.kept?.length ?? 0) === 0) { // #6784: every kept probe was ruled invalid: no oracle remains, so the lane takes today's gates (conformance review) rather than merge on declared checks alone
          fallback = "no_oracle_after_disputes";
          ev({ event: "THIN_SKIPPED", fallback, reasons: [fallback], dropped_invalid: Object.keys(tr.probeState?.rulings ?? {}).filter((id) => tr.probeState.rulings[id] === "invalid") });
        }
        if (!fallback && tr.stop !== "all_pass") {
          const list = [...tr.probeFail.map((m) => `- probe ${m.id}${m.checks ? `: ${m.checks}` : ""}${tr.disputes[m.id] ? ` (disputed by the builder: ${String(tr.disputes[m.id]).split("\n")[0].slice(0, 200)})` : ""}`), ...tr.checkFail.map((c) => `- declared check \`${c.command}\` (exit ${c.rc})`)].join("\n");
          return await needsHuman(`The thin lane could not satisfy its independent acceptance probes (stopped: ${tr.stop} after ${tr.rounds} round(s)); nothing merged. The branch holds the builder's work:\n${list}`, OUTCOME_CODES.CONFORMANCE_UNIMPLEMENTED);
        }
        const thinFiles = fallback ? [] : await changedFiles();
        if (!fallback && riskPathHits(thinFiles, riskPaths).length) fallback = "risk_path"; // the diff reached a risk path: the current gates judge it
        let tc = null;
        if (!fallback) {
          const lightArgs = { title: iss.title, issueText, result: (await readResult()) ?? result, files: thinFiles, predictedFiles: null };
          const problemsOf = (c) => { const v = validateContract(c, issueText, { repro: false, pages: pagesConfig, design: designConfig, baseFiles: null, testPlan: false, probeGated: true }); return v?.ok ? [] : (v?.problems ?? ["not validated"]); };
          tc = thinContract({ probes: [], ...lightArgs }); // declared-check rows only: probe commands point into runTmp, which dies with the run, so a rerun of the posted contract would execute dead paths. thinRecheck runs the kept probes itself.
          const bad = problemsOf(tc);
          if (bad.length) { ev({ event: "THIN_CONTRACT_INVALID", problems: bad }); tc = null; fallback = "contract_invalid"; } // the reason is logged: a silent fallback here hid that no live lane finished thin
        }
        if (fallback) {
          thinFallback = fallback; thinFell = true;
          T.decisions.push(fallback === "no_oracle_after_disputes" ? `FORGE:DECISION: THIN_NO_ORACLE_AFTER_DISPUTES: every kept probe was ruled invalid by the adjudicator, so no independent oracle remains; the lane runs today's gates (conformance review) rather than merge on declared checks alone`
            : fallback === "no_oracle" ? `FORGE:DECISION: THIN_NO_ORACLE (${tr.reason}): no independent probe failed on the base tree, so none can gate this change; the lane runs today's gates (conformance review) rather than merge ungated`
            : `FORGE:DECISION: the thin lane fell back to today's gates (${fallback})`);
        } else {
          lightDone = true; thinGated = true; frozen = historyRows(tc); hash = contractHash(contractJson(frozen)); postContractHash = hash;
          let body = renderContract(frozen, hash, { scope: scopeHash, base: lane });
          if (body.length > MAX_COMMENT_CHARS - 500) body = renderContract(frozen, hash, { compact: true, scope: scopeHash, base: lane });
          await post(["FORGE:CONTRACT", "FORGE:PLAN"], body);
          await claimSurfaceSlots(frozen);
          ev({ event: "CONTRACT_FROZEN", hash, requirements: frozen.requirements.length, deferred: 0, derived: "thin", named_files: namedPaths(iss.body ?? "").length });
          await emit({ event: "CONTRACT_FROZEN", hash, requirements: frozen.requirements.length, deferred: 0, derived: "thin", named_files: namedPaths(iss.body ?? "").length });
          T.decisions.push(`Thin lane: one builder session${tr.rounds > 1 ? ` and ${tr.rounds - 1} probe feedback round(s)` : ""}, ${tr.kept.length} independent probe(s) all passing${Object.keys(tr.probeState?.rulings ?? {}).length ? " (after adjudication)" : ""}, contract ${hash} derived from the diff; gated by the probes, no conformance review`);
          thinState = tr.probeState; thinProbedHead = await sessionHead(); thinVerify = { probes: tr.kept.length, failing: [] }; thinGatedHash = hash; thinGateDet = makeStuckDetector();
          const droppedInvalid = Object.keys(tr.probeState?.rulings ?? {}).filter((id) => tr.probeState.rulings[id] === "invalid");
          if (droppedInvalid.length) T.decisions.push(`FORGE:DECISION: THIN_ADJUDICATED: probe(s) ${droppedInvalid.join(", ")} ruled invalid by a fresh adjudicator and dropped from the gate (the ruling is in the FORGE:THIN_PROBES comment)`);
          try { await thinPersist?.({ rounds: tr.rounds, stop: tr.stop }); } catch (e) { T.anomalies.push(`FORGE:THIN_PROBES artifact not written: ${String(e?.message ?? e).split("\n")[0].slice(0, 160)}`); } // best effort: the lane never fails for the comment; the artifact now also names the contract the probes gate
          /** One run of the kept probes and the declared checks on the lane worktree's head. -> {probeFail, checkFail, passed, results} or {done} when a base-red guard already ended the lane. */
          const thinProbeRound = async () => {
            let results, ck;
            try { results = await probeRun({ where: "head", entries: tr.kept }); ck = await checkRun(); } catch (e) { if (e?.thinEnd) return { done: e.thinEnd }; throw e; }
            const probeFail = tr.kept.filter((m) => results[m.id]?.rc !== 0);
            const checkFail = chargeChecks(thinState ?? tr.probeState, ck.failing.map((c) => ({ command: c.command, rc: c.rc, output: c.output }))); // #6933: stable ids; a check ruled unrelated is not charged
            thinProbedHead = await sessionHead();
            thinVerify = { probes: tr.kept.length, failing: [...probeFail.map((m) => m.id), ...checkFail.map((c) => c.id)] }; // the forgedock/verify check-run (reportVerify) carries the thin gate
            return { probeFail, checkFail, passed: tr.kept.length - probeFail.length + Math.max(0, (Number(ck.ran) || 0) - checkFail.length), results };
          };
          thinRecheck = async () => { // a moved head (base-sync, CI fix): the kept probes and the declared checks run again
            const r = await thinProbeRound();
            if (r.done) return { done: r.done }; // a base-red guard already finished the lane: hand its result to the caller
            const failures = [...r.probeFail.map((m) => ({ code: "thin.probe_failed", detail: `probe ${m.id}${m.checks ? ` (${m.checks})` : ""} exit ${r.results[m.id]?.rc}. Probe code:\n${m.code ?? ""}\nFull output (nothing cut, #6734):\n${String(r.results[m.id]?.output ?? "")}` })), ...r.checkFail.map((c) => ({ code: "thin.check_failed", detail: `declared check ${c.command} exit ${c.rc}. Full output (nothing cut, #6734):\n${String(c.output ?? "")}` }))];
            ev({ event: "THIN_RECHECK", probes: tr.kept.length, failing: failures.length });
            return { fail: failures.length > 0, verdict: failures.length ? "NONCONFORMING" : "CONFORMS", reason: failures.map((f) => `${f.code}: ${f.detail}`).join("; "), failures };
          };
          thinRound = thinProbeRound; thinTr = tr; thinBuildText = buildText; thinHead = sessionHead; // the merge gate (thinGate, defined with the merge phase below) reuses these
          stage = "plan"; liveKeys = ["investigation"]; result = (await readResult()) ?? result;
        }
      }
      if (((lightTry || ffGo) && !thinTry) || thinFell) {
        { const f = await gateBuild(toolFiles()); if (f) return f; } // #5434, #5804: the light build is an implement-class session
        liveKeys = ["implementation"]; stage = "implement"; phaseLedger.enter("implement");
        tb.setSize(recoverySize(laneSize({ labels: (iss?.labels ?? []).map((l) => l?.name ?? l) }), recover)); // #4505
        const lightBase = pagesConfig ? String(await git(["ls-tree", "-r", "-z", "--name-only", base]).catch(() => "")).split("\0").filter(Boolean) : null; // #5648: pages already on the base are modified, not new
        const lr = await runLightStep({ title: iss.title, issueText, riskPaths, predictedFiles: lightPred ?? namedPaths(iss.body ?? ""), cfg: o.light ?? {}, reproRequired: reproOn(), validate: (c) => validateContract(c, issueText, { repro: reproOn(), pages: pagesConfig, design: designConfig, baseFiles: lightBase, testPlan: reproOn() }),
          build: () => (thinFell ? Promise.resolve() : builder(++attemptN, (ffGo ? FF_BUILD_LEAD : "") + lightBuildPrompt(issue, tcOpts()) + hotspotBuildRule(hotFacts) + enumeratingBuildRule(enumList) + invariantsBuildRule(vcfg.invariants), ffGo ? sessionId : null, true, undefined, { trigger: "build" })),
          readResult, checkpoint: () => checkpoint("light build"), changedFiles, reproOf, numstat: () => git(["diff", "--numstat", `${base}...HEAD`]),
          runTests: async (cmds) => (io.runCommand ? runLightTests({ commands: mergeChecks(vcfg.invariants ?? [], cmds).commands, parallelism: Number(verifyParallelism()) || 1, now, timeoutMs: vcfg.precheckTimeoutSeconds * 1000, acquire: () => heavyAcquire("precheck"), // #4451: host-capped
            run: ({ command, timeoutMs, workers }) => { const env = laneEnv(); return io.runCommand({ command, cwd: wt, timeoutMs, env: env.FORGE_HOST_PARALLELISM ? { ...env, FORGE_HOST_PARALLELISM: String(workers) } : env }); } }) : null),
          fixTests: (failed) => builder(++attemptN, precheckFailurePrompt(capLogsEv(failed.map((f) => ({ ...f, log: f.output }))).map((f) => ({ command: f.command, rc: f.rc, output: f.log })), vcfg.mode), sessionId, false, undefined, { mode: "resume", trigger: "precheck" }),
          apiShape: () => (io.apiShape ? io.apiShape({ cwd: wt, base }).catch(() => null) : null) });
        stage = "plan"; liveKeys = ["investigation"]; result = (await readResult()) ?? result;
        if (!lr.upgrade) {
          lightDone = true; light = true; frozen = historyRows(lr.contract); hash = contractHash(contractJson(frozen));
          postContractHash = hash;
          let body = renderContract(frozen, hash, { scope: scopeHash, base: lane });
          if (body.length > MAX_COMMENT_CHARS - 500) body = renderContract(frozen, hash, { compact: true, scope: scopeHash, base: lane });
          await post(["FORGE:CONTRACT", "FORGE:PLAN"], body);
          await claimSurfaceSlots(frozen);
          ev({ event: "CONTRACT_FROZEN", hash, requirements: frozen.requirements.length, deferred: 0, derived: "light", named_files: namedPaths(iss.body ?? "").length });
          await emit({ event: "CONTRACT_FROZEN", hash, requirements: frozen.requirements.length, deferred: 0, derived: "light", named_files: namedPaths(iss.body ?? "").length });
          ev({ event: "LIGHT_DONE", files: lr.files.length, test_failures: lr.testFailures, repro: lr.repro, cost_usd: usage.cost_usd });
          T.decisions.push(`Light lane: one builder session, contract ${hash} derived from the diff and the test`);
          if (ffGo) { T.decisions.push(skippedLine(lightElig)); await flushStages({ status: "fixed" }, ["investigation"]); } // #5426: FORGE:INVESTIGATION is read downstream
          try { await post("FORGE:LITE", renderLiteReceipt({ lr, eligibility: lightElig, costUsd: usage.cost_usd, contractHash: hash, skipped: ffGo ? skippedStages(lightElig) : [] })); } catch { /* #4452: the receipt is best effort */ }
        } else {
          lightCommits = lr.files.length > 0;
          ev({ event: "LIGHT_UPGRADE", reasons: lr.reasons, codes: lr.reasons.map((x) => x.code), cost_usd: usage.cost_usd });
          lightUpgrade = lr.reasons.map((x) => x.code);
          T.decisions.push(`Light lane upgraded to the full lane: ${lr.reasons.map((x) => x.code).join(", ")}`);
          try { await post("FORGE:LITE", renderLiteReceipt({ lr, eligibility: lightElig, costUsd: usage.cost_usd })); } catch { /* #4452: the receipt is best effort */ }
          const d = buildResumeDigest({ state: null, comments: trustedComments, contract: null, files: lr.files, lane });
          resumeNote = d.text + upgradeNote(lr.reasons);
          result = null; // the light result.json must not read as the plan's verdict
          if (io.fs.write) { try { await io.fs.write(`${wt}/${RESULT_FILE}`, "{}\n"); } catch { /* the plan overwrites it */ } }
          hotFacts = await hotspotsOf({ paths: namedPaths(iss.body ?? "") }); // #4451: the full lane keeps its plan facts
          ctxPack = await contextPackStep();
        }
      }
      if (!frozen) {
        if (ffPlan === "contract") await phaseLedger.during("contract", () => builder(++attemptN, contractStepPrompt(issue, tcOpts()) + recoverNote() + decisionsNote, sessionId, true, planPrompt, { mode: "resume", trigger: "plan" })); // #5426: same session, investigation already written
        else if (ffPlan === "full") { const tPrompt = now(), planText = planPrompt(); setupStep("prompt_assembly", tPrompt); await builder(++attemptN, planText + (hasCommits || lightCommits ? PLAN_RERUN_NOTE.replace("BASE", lane) : "") + recoverNote() + resumeNote + decisionsNote, null, true, planPrompt, { trigger: "plan" }); }
        planned = true;
        result = await readResult();
        const evidence = (Array.isArray(result?.evidence) ? result.evidence : []).filter((x) => typeof x === "string" && x.trim());
        const closes = ["invalid", "already-fixed"].includes(result?.status);
        if (closes || result?.status === "blocked") await flushStages(result, ["investigation"]); // the evidence comment for invalid/already-fixed
        T.validate = [result?.status ? String(result.status === "fixed" ? "CONFIRMED" : result.status).toUpperCase() : "CONFIRMED", `${evidence.length} evidence item(s)`];
        if (closes && isClassSync(iss)) return await finish("invalid", `class-sync living issue: the ${result.status} verdict does not close it, only Herald does (#6681)`, {}); // left open, no terminal label
        if (closes && !evidence.length) return await needsHuman(`Builder reported "${result.status}" without evidence, so the issue is not closed automatically.\n\n${result.summary ?? "(no summary)"}`, OUTCOME_CODES.BUILDER_NO_EVIDENCE);
        const prodFail = closes ? prodFailureSignal(trustedComments) : null; // #5734: a recorded prod failure overrides ancestry
        if (prodFail) return await needsHuman(prodFailNote(result.status, prodFail), OUTCOME_CODES.BUILDER_NO_EVIDENCE);
        if (closes) {
          T.plan = "skipped"; T.implement = "skipped"; T.review = "skipped"; T.pr = "none"; T.merge = "n/a";
          T.decisions.push(`Builder verdict: ${result.status}`);
          // #5152: already-fixed is delivered behaviour (`completed`); only invalid is dropped scope (`not planned`)
          await Promise.all([result.status === "already-fixed" && (await closeBlockers("completed", resumed?.pr ?? null)).length ? null : ghw(["issue", "close", String(issue), "-R", repo, "--reason", result.status === "already-fixed" ? "completed" : "not planned"]), label("invalid")]); // #5437: independent calls
          if (result.status === "invalid") { const f = await resolveFindingLabel({ io, issue, labels: iss.labels, reason: "invalid" }); if (f.error) T.anomalies.push(`finding label not resolved: ${f.error}`); } // #5254
          return await finish("invalid", result.summary ?? result.status, result.status === "already-fixed" ? { close: "already-fixed" } : {});
        }
        const blocked = await endIfBlocked(planPrompt);
        if (blocked) return blocked;
        if (ffFresh && elig.mode === "shadow") { const tri = await ffTriageOf(null); ev(fastForwardEvent(fastForwardEligibility({ title: iss.title, body: iss.body ?? "", labels: iss.labels ?? [], triage: tri, textFiles: namedPaths(iss.body ?? ""), riskPaths, hotspots: (hotFacts?.files ?? []).filter((f) => tri.files.includes(f?.path ?? f)), cfg: o.light ?? {} }), tri, { shadow: true })); } // #5426: zero extra cost, no extra runner call
        { const f = await gateBuild(toolFiles()); if (f) return f; } // #5434, #5804: the contract checks below run commands with the lane env
        // #4353: the engine's scope gate is the only scope authority; a pure file-scope validate is dropped before it is checked or frozen
        const dropScope = (c) => {
          const d = dropScopeValidates(c);
          if (d.dropped.length) {
            ev({ event: "CONTRACT_SCOPE_VALIDATE_DROPPED", runs: d.dropped });
            const note = `Scope-check validate ${d.dropped.map((x) => x.id).join(", ")} dropped at contract freeze: the engine's scope gate (deliverables plus typed amendments) enforces scope`;
            if (!T.decisions.includes(note)) T.decisions.push(note);
          }
          const o = tagOutOfBand(d.contract); // #4404: a requirement measured outside the lane is judged by its instrumentation
          if (o.tagged.length) {
            ev({ event: "CONTRACT_OUT_OF_BAND_TAGGED", ids: o.tagged });
            const note = `Requirement(s) ${o.tagged.join(", ")} tagged verify out_of_band at contract freeze (measured by a job outside the lane)`;
            if (!T.decisions.includes(note)) T.decisions.push(note);
          }
          return o.contract;
        };
        let contract = dropScope(await readContract());
        { // #6285: the design gate runs as soon as the plan names its files: before contract correction, freeze and any builder spend
          const early = (contract?.deliverables ?? []).map((d) => d?.path).filter(Boolean);
          if (designConfig && early.length) {
            const eBase = String(await git(["ls-tree", "--name-only", base, "--", ...early]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean);
            const eInh = await inheritedDesign(), eRoute = designGate({ files: early, cfg: designConfig, comments: [...(iss?.comments ?? []).filter(isTrustedIssueComment), ...eInh.comments], labels: [...(iss?.labels ?? []), ...eInh.labels], baseFiles: eBase });
            if (eRoute.route && eRoute.blocked) {
              ev({ event: "DESIGN_ROUTED", pages: eRoute.pages, blocked: true, early: true });
              T.decisions.push(`Design gate: ${eRoute.reason} (design.gate: blocking, lane stopped at the plan)`);
              await flushStages(result ?? { status: "fixed" }, ["investigation"]);
              return await needsHuman(`Design gate (forge.yaml design.gate: blocking): ${eRoute.reason}.\n\nStopped right after the plan, before the contract froze and before any build. Run /design on #${issue}; a FORGE:DESIGN_SPEC comment or the \`${designConfig.specLabel}\` label lifts the hold.`, OUTCOME_CODES.DESIGN_SPEC_REQUIRED, { ask: `Run /design for #${issue} (${eRoute.pages.slice(0, 3).join(", ")})` });
            }
          }
        }
        freezeTracked = (await depOwnerOf()).files;
        contract = freezeRewrites(contract);
        await persistGenChecks();
        await refreshIssue("contract validation");
        const snapContract = (c) => { // #5244: a near-verbatim quote snaps to the issue's exact sentence instead of ending needs-human
          const sq = snapQuotes(c, issueText);
          for (const x of sq.snapped) { ev({ event: "CONTRACT_QUOTE_SNAPPED", id: x.id }); T.decisions.push(`Contract quote ${x.id} snapped to the issue sentence "${x.to.slice(0, 120)}"`); }
          const repaired = autoRepairContract(sq.contract, { spans: segmentSpans(issueText), testRunners, fillRows: reproOn() }); // deterministic fixes before any contract_correction attempt
          if (Object.keys(repaired).length) { ev({ event: "CONTRACT_AUTOREPAIR", rules: repaired }); void emit({ event: "CONTRACT_AUTOREPAIR", rules: repaired }); T.decisions.push(`Contract auto-repaired by the engine (no model attempt): ${Object.entries(repaired).map(([k, n]) => `${k} x${n}`).join(", ")}`); }
          return sq.contract;
        };
        contract = snapContract(contract);
        { const ri = addRealInfraRow(contract, Object.keys(vcfg.sandboxes ?? {})); if (ri !== contract) { contract = ri; T.decisions.push("Real-infra V-row added at freeze (#6494): seam deliverables rerun on a test sandbox"); } }
        await classifyStage(sessionId ? (problems) => builder(++attemptN, `${contractCorrectionPrompt(problems)}\nThis concerns .forge-lean/classification.json: fix only the invalid fields.`, sessionId, false, planPrompt, { trigger: "contract_correction" }) : null);
        const wtRead = (p) => { try { return readFileSync(join(wt, p), "utf8"); } catch { return ""; } }; // #5585: noindex pages are not public
        const freezeBase = pagesConfig ? String(await git(["ls-tree", "-r", "-z", "--name-only", base]).catch(() => "")).split("\0").filter(Boolean) : null; // #5648
        let vc = validateContract(contract, issueText, { repro: reproOn(), pages: pagesConfig, design: designConfig, baseFiles: freezeBase, testPlan: reproOn(), readFile: wtRead, reproRecipe });
        { const tp = await toolProbeStep(contract); if (tp !== contract) { contract = snapContract(tp); vc = validateContract(contract, issueText, { repro: reproOn(), pages: pagesConfig, design: designConfig, baseFiles: freezeBase, testPlan: reproOn(), readFile: wtRead, reproRecipe }); } } // #6269: resolve every validate tool in the lane image first
        const found0 = await preflightValidates(contract); // #4328: validate commands the host cannot run share the one correction
        probeSeed = null;
        let missed = found0;
        // #5653: an unrunnable command is rewritten from the repo catalogue (forge.yaml recipes first, then CI-derived) before any builder correction
        if (found0.length) {
          const texts = (validateCatalogSources ?? DEFAULT_CATALOG_SOURCES).map(wtRead);
          const rw = rewriteMissed(contract, mergeRecipes(validateRecipes, deriveCatalog(texts)), found0.flatMap((m) => m.ids ?? []), applyValidateRecipes);
          if (rw.applied.length) {
            contract = snapContract(rw.contract);
            for (const x of rw.applied) T.decisions.push(`validate catalogue rewrote unrunnable ${x.id}: \`${x.from}\` -> \`${x.to}\``);
            vc = validateContract(contract, issueText, { repro: reproOn(), pages: pagesConfig, design: designConfig, baseFiles: freezeBase, testPlan: reproOn(), readFile: wtRead, reproRecipe });
            missed = await preflightValidates(contract);
          }
        }
        let misses = missed;
        const correctContract = async (problems, note) => {
          T.decisions.push(`Contract rejected (${problems[0]}); ${note}`);
          // #5821: lean.api_roles may name contract_correction: one API call over the contract file instead of a resumed builder turn; any failure uses the resume below
          let viaApi = false;
          if (o.apiRoles?.includes("contract_correction")) {
            try {
              const rr = await callRunner({ role: "contract_correction", issue, cwd: wt, model: reviewerModel, resume: null, system: CONTRACT_CORRECTION_SYSTEM, noTools: true, apiEligible: true, apiOnly: true, prompt: contractCorrectionApiPrompt(problems, await io.fs.read(`${wt}/${CONTRACT_FILE}`).catch(() => "")) });
              const fixed = JSON.parse(/```(?:json)?\s*([\s\S]*?)```/.exec(rr?.text ?? "")?.[1] ?? rr?.text ?? "");
              if (fixed && typeof fixed === "object" && !Array.isArray(fixed)) { await io.fs.write(`${wt}/${CONTRACT_FILE}`, JSON.stringify(fixed, null, 1)); await attempt("implement", ++attemptN, rr, null, "contract_correction"); viaApi = true; }
            } catch (e) { if (e?.deferUsageLimit || e?.deferCode) throw e; }
          }
          if (!viaApi) await builder(++attemptN, contractCorrectionPrompt(problems), sessionId, false, planPrompt, { trigger: "contract_correction" });
          contract = freezeRewrites(dropScope(await readContract()));
          await persistGenChecks();
          await refreshIssue("contract validation");
          contract = snapContract(contract);
          vc = validateContract(contract, issueText, { repro: reproOn(), pages: pagesConfig, design: designConfig, baseFiles: freezeBase, testPlan: reproOn(), readFile: wtRead, reproRecipe });
        };
        for (const adv of realInfraAdvisories(contract)) T.decisions.push(`Real-infra advisory (shadow, #6494): ${adv}`);
        const hostOnly = () => hostOnlyProblems(contract); // #5749: a host-only wrapper or busy loop in a frozen command is corrected at freeze
        if ((!vc.ok || missed.length || testRunnerProblems(contract, testRunners).length || hostOnly().length) && sessionId) {
          await correctContract([...vc.problems, ...preflightProblems(missed), ...testRunnerProblems(contract, testRunners), ...hostOnly()], "resumed once");
          if (missed.length) misses = await preflightValidates(contract);
        }
        // #5623: builder-correctable contract problems get up to contractMaxCorrections rounds (default 3), each with only the
        // problems still open; the round ends early when a correction changes nothing (same problem set twice).
        let rounds = vc.ok ? 0 : 1, lastProblems = null;
        while (!vc.ok && sessionId && rounds < contractMaxCorrections && contractSelfCorrectable(vc.problems)) {
          const key = JSON.stringify([...vc.problems].sort());
          if (key === lastProblems) break;
          lastProblems = key; rounds++;
          await correctContract(vc.problems, `${vc.problems.length} problem(s) still open, correction round ${rounds} of ${contractMaxCorrections}`);
        }
        if (!vc.ok) ev({ event: "CONTRACT_INVALID_RULES", rules: contractRuleCounts(vc.problems) }), await emit({ event: "CONTRACT_INVALID_RULES", rules: contractRuleCounts(vc.problems) }); // #5587: per-rule counts for the batch false-park rate
        planMisses = misses;
        if (found0.length) {
          ev({ event: "VALIDATE_PREFLIGHT", misses: misses.map((m) => ({ ids: m.ids, tool: m.tool, kind: m.kind, source: m.source })), found: found0.map((m) => ({ ids: m.ids, tool: m.tool, kind: m.kind, source: m.source })), corrected: misses.length === 0 });
          if (misses.length) {
            T.anomalies.push(`Validate preflight: the host lacks ${misses.map((m) => m.tool).join(", ")} after the contract correction (advisory; a failed rerun ends env.tool_missing)`);
            T.decisions.push(`Validate preflight left ${misses.length} miss(es) after one correction; contract frozen anyway`);
          }
        }
        await flushStages(result ?? { status: "fixed" }, ["investigation"]); // always posted: FORGE:INVESTIGATION/VALIDATE are read downstream
        if (!vc.ok) return await needsHuman(`The builder's contract is still invalid after ${rounds} correction(s):\n${vc.problems.slice(0, 12).map((x) => `- ${x}`).join("\n")}`, OUTCOME_CODES.CONTRACT_INVALID, { ...(issueEdited ? { issueEdited: true } : {}), ...(vc.problems.every((x) => /: quote is not verbatim/.test(x)) ? { quoteMismatch: true } : {}) });
        { const ho = hostOnly(); if (ho.length) return await needsHuman(`The builder's contract still has host-only or busy-loop commands after correction (#5749); nothing was built:\n${ho.slice(0, 12).map((x) => `- ${x}`).join("\n")}`, OUTCOME_CODES.CONTRACT_INVALID, { ...(issueEdited ? { issueEdited: true } : {}) }); }
        frozen = historyRows(contract); // #4694 guards
        frozen = withDecisionRows(frozen, readDecisionIndex(repo)); // #4695: anchored decisions on the deliverable paths; one index read
        await takeHotAreas((frozen.deliverables ?? []).map((d) => d?.path)); // #5751: the contract's paths before building
        const hRows = (frozen.preserve ?? []).filter((p) => p.source === "decision");
        if (hRows.length) T.decisions.push(`Anchored decisions bind this lane: ${hRows.map((p) => `${p.id} (${p.decision})`).join(", ")}`);
        hash = contractHash(contractJson(frozen));
        let body = renderContract(frozen, hash, { scope: scopeHash, base: lane });
        if (body.length > MAX_COMMENT_CHARS - 500) body = renderContract(frozen, hash, { compact: true, scope: scopeHash, base: lane }); // the JSON must survive the comment cap
        await post(["FORGE:CONTRACT", "FORGE:PLAN"], body);
        const deferredN = frozen.requirements.filter((r) => TRACKED.includes(r.disposition)).length;
        ev({ event: "CONTRACT_FROZEN", hash, requirements: frozen.requirements.length, deferred: deferredN, named_files: namedPaths(iss.body ?? "").length });
        await emit({ event: "CONTRACT_FROZEN", hash, requirements: frozen.requirements.length, deferred: deferredN, named_files: namedPaths(iss.body ?? "").length });
        T.decisions.push(`Contract frozen (${hash}): ${frozen.requirements.length} requirement(s), ${deferredN} deferred pending review`);
        if (parseProbesMode(o.verify?.probes) !== "off") { // #6713: independent tester: issue body + frozen requirements + repo map only; a failure never stops the lane
          try {
            const repoMap = String(await git(["ls-files"]).catch(() => "")).split("\n").slice(0, 20000).join("\n");
            probesState = await runProbes({ mode: o.verify.probes, wt, issueBody: iss?.body ?? "", requirements: frozen.requirements, repoMap, call: (a) => callRunner({ ...a, issue, cwd: wt, model: reviewerModel }), post: (m, b) => post(m, b), ev });
            if (probesState?.probes) T.decisions.push(`Probes ${probesState.hash}: ${probesState.inLane.length} in-lane, ${probesState.postRelease.length} post-release (verify.probes: ${o.verify.probes})`);
          } catch (e) { ev({ event: "PROBES_FAILED", error: String(e?.message ?? e).slice(0, 200) }); }
        }
        { // #6563: requirement count is a size signal: a large frozen contract in disjoint path clusters is split before implement
          const child = /^\*\*Parent\*\*:\s*#\d+/m.test(iss?.body ?? "") || (iss?.comments ?? []).some((c) => String(c?.body ?? c).trimStart().startsWith("<!-- FORGE:DECOMPOSED"));
          const dd = child ? null : decomposeDecision(frozen, { maxRequirements, maxSubissues: MAX_SUBISSUES });
          if (dd) {
            ev({ event: "DECOMPOSE_DECISION", count: dd.count, clusters: dd.clusters.length, verdict: dd.verdict, reason: dd.reason, coupled: dd.coupled });
            if (dd.verdict === "split") return await fileSplit({ kind: "split", rationale: dd.rationale, subissues: dd.subissues, serialized: [] }, `The frozen contract has ${dd.count} requirements in ${dd.clusters.length} disjoint path clusters (decomposition.max_requirements ${maxRequirements}).`, (ns) => ns.map((n) => `#${n}`).join(", "));
            if (dd.coupled) {
              T.decisions.push(`Decompose decision: ${dd.count} requirements stay one lane (${dd.reason}); work the contract as an ordered checklist, one requirement at a time`);
              await checkpoint("decompose-checklist"); // a context restart resumes from this commit instead of redoing work
            }
          }
        }
      } else {
        T.validate = lightDone ? "light lane (no plan session)" : resumed ? "resumed (existing branch)" : "recovered (frozen contract)";
      }
      if (planOnly) { // #5831: a plan lane ends right after the freeze: nothing is built, labelled, committed or pushed
        const baseSha = String(await git(["rev-parse", base]).catch(() => "")).trim();
        ev({ event: "STACK_PLANNED", hash, baseSha });
        T.validate = ["PLANNED", `contract ${hash} frozen on ${baseSha.slice(0, 12)}; build waits for its dependency`];
        return finish("planned", `contract ${hash} frozen; build starts once its dependencies merged`, { planned: { contractHash: hash, baseSha }, code: OUTCOME_CODES.COMPLETED }, OUTCOME_CODES.COMPLETED);
      }
      const dgFiles = (frozen?.deliverables ?? []).map((d) => d?.path).filter(Boolean);
      const dgInh = designConfig ? await inheritedDesign() : { comments: [], labels: [] };
      const designComments = [...(iss?.comments ?? []).filter(isTrustedIssueComment), ...dgInh.comments];
      const dgBase = dgFiles.length && designConfig ? String(await git(["ls-tree", "--name-only", base, "--", ...dgFiles]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean) : []; // #5648: deliverables already on the base are modified pages
      const designRoute = designGate({ files: dgFiles, cfg: designConfig, comments: designComments, labels: [...(iss?.labels ?? []), ...dgInh.labels], baseFiles: dgBase }); // #5330: opt-in (forge.yaml design.routes): a page without a FORGE:DESIGN_SPEC goes to /design
      if (designRoute.route) {
        ev({ event: "DESIGN_ROUTED", pages: designRoute.pages, blocked: designRoute.blocked });
        T.decisions.push(`Design gate: ${designRoute.reason}${designRoute.blocked ? " (design.gate: blocking, lane stopped)" : " (advisory)"}`);
        if (designRoute.blocked) return await needsHuman(`Design gate (forge.yaml design.gate: blocking): ${designRoute.reason}.\n\nRun /design on #${issue}; a FORGE:DESIGN_SPEC comment or the \`${designConfig.specLabel}\` label lifts the hold.`, OUTCOME_CODES.DESIGN_SPEC_REQUIRED, { ask: `Run /design for #${issue} (${designRoute.pages.slice(0, 3).join(", ")})` });
      }
      { // #5447: the test plan's declared env is checked on the host the lane runs on before building; a missing runner is provisioned once, else the lane ends env.tool_missing (the orchestrator re-places it on a host that has it)
        const deps5683 = await depOwnerOf(), projEnv = () => { const e = laneEnv(); const d = projectBinDirs(wt, deps5683.files); if (d.length) e.PATH = withLocalBins(e.PATH ?? process.env.PATH ?? "", d); return e; };
        let checkIds6480 = []; try { checkIds6480 = Object.keys(JSON.parse(readFileSync(join(wt, ".forge/post-deploy-checks.json"), "utf8"))); } catch { /* none */ } // #6480
        const capNames6523 = [...(o.hostCaps?.hostCapabilities ?? []), ...(o.hostCaps?.offloadWrappers ?? []), ...(o.relayCaps ?? [])]; // #6523: SSH aliases and relayed capabilities are not host tools
        const projDeps = declaredEnv(frozen, deps5683.files, { checkIds: checkIds6480, capabilities: capNames6523 }).filter((t) => deps5683.owner(t) !== null); // #5683: a sub-project's declared dependency is prepared and resolved through its bin dirs, never a host tool
        const probeEnv = async () => { const miss = []; for (const t of declaredEnv(frozen, deps5683.files, { checkIds: checkIds6480, capabilities: capNames6523 })) { if (deps5683.owner(t) !== null) continue; const r = io.runCommand ? await io.runCommand({ command: envProbeCommand(t), cwd: wt, timeoutMs: 30000, env: projEnv() }).catch(() => ({ rc: 1 })) : { rc: 0 }; if ((r?.rc ?? 0) !== 0) miss.push(t); } return miss; };
        let envMiss = await probeEnv();
        if (projDeps.length && io.deps?.prepare) { try { await io.deps.prepare({ wt, repoKey: depcacheNamespace({ repo, fallback: repoKey(cwd) }), env: toolchain?.env ?? undefined }); ev({ event: "TESTPLAN_ENV_PROJECT_DEPS", names: projDeps }); } catch { /* the install gate reports failures */ } }
        if (envMiss.length) {
          try {
            if (io.deps?.prepare) await io.deps.prepare({ wt, repoKey: depcacheNamespace({ repo, fallback: repoKey(cwd) }), env: toolchain?.env ?? undefined });
            if (envMiss.includes("pytest") && io.runCommand) await io.runCommand({ command: "python3 -m pip install --user --quiet pytest", cwd: wt, timeoutMs: 180000, env: laneEnv() });
            envMiss = await probeEnv();
            ev({ event: "TESTPLAN_ENV_PROVISIONED", remaining: envMiss });
          } catch { /* keep the original miss */ }
        }
        { const inRepo = envMiss.filter((t) => resolvesInRepo(t, deps5683.files)); if (inRepo.length) { envMiss = envMiss.filter((t) => !inRepo.includes(t)); T.anomalies.push(`Test-plan env ${inRepo.join(", ")} resolves inside the repo (a module, not a host tool); not an env.tool_missing park (#6571)`); } }
        if (envMiss.length) return await needsHuman(`This host lacks ${envMiss.join(", ")}, which the contract's test plan declares in env; the lane is re-placed on a host that has it before the builder implements.`, OUTCOME_CODES.ENV_TOOL_MISSING);
      }
      { // #5450: the frozen validate entries' `env` names verify.sandboxes; none declared: no provider call
        const names = envNamesOf(frozen);
        if (names.length && !sandboxDown) {
          const labels = dockerLabels({ batch: o.batchId ?? "adhoc", lane: `lean-${issue}`, issue, expires: now() + LEDGER_TTL_MS });
          const sb = await provisionSandboxes({ names, specs: vcfg.sandboxes ?? {}, lane: `lean-${issue}`, docker: (a) => io.docker(a), exec: (a) => io.runCommand({ command: a.command, cwd: wt, timeoutMs: 600000, env: { ...laneEnv(), ...a.env } }).then((x) => x?.r ?? x), ledger, labels, cwd: wt, now, cache: batchImageCache });
          if (!sb.ok) return await needsHuman(`Test sandbox unavailable (${sb.reason}): ${sb.detail}. Nothing was skipped and nothing merged.`, sb.reason === "no_docker" ? OUTCOME_CODES.ENV_TOOL_MISSING : OUTCOME_CODES.ENGINE_ERROR);
          sandboxEnv = sb.env; sandboxDown = sb.down;
          for (const l of sb.lines) T.decisions.push(l);
        }
      }
      if (o.placement?.where === "remote" && !recover) { // #4785: the frozen validate commands need a tool only the host has
        const relayed = new Set(o.relayCaps ?? []); // #4778: a relayed capability is served to the sandbox, so the lane builds there
        const hn = contractHostNeeds(frozen, o.hostCaps && { ...o.hostCaps, hostCapabilities: (o.hostCaps.hostCapabilities ?? []).filter((c) => !relayed.has(c)) });
        if (hn.caps.length) return await needsHuman(`Remote sandbox lacks host capability ${hn.caps.join(", ")}, which the frozen contract's validate command(s) ${hn.ids.join(", ")} need.\n\nThe dispatching host has it; the lane is recovered locally with the frozen contract.`, OUTCOME_CODES.ENV_CAPABILITY_REMOTE);
        // #5331: a tool the sandbox itself lacks (probed where the lane runs) ends the lane before the builder implements; the tool-missing recovery places it on the host (orchestrate placeOf)
        const remoteDeps = await depOwnerOf(); // #5683: a tool that is a tracked manifest dependency is prepared in the sandbox, never a lane_tools recipe or a host tool
        const ownedDep = (t) => t === "forgedock" || remoteDeps.owner(t) !== null, notOwned = (m) => ({ ...m, tools: m.tools.filter((t) => !ownedDep(t)) });
        let rawMisses = planMisses ?? await preflightValidates(frozen).catch(() => []);
        let tm0 = toolMisses(rawMisses), tm = notOwned(tm0);
        if (tm0.tools.length && !tm.tools.length) { try { if (io.deps?.prepare) await io.deps.prepare({ wt, repoKey: depcacheNamespace({ repo, fallback: repoKey(cwd) }), env: toolchain?.env ?? undefined }); ev({ event: "REMOTE_PROJECT_DEPS", tools: tm0.tools }); } catch { /* the install gate reports failures */ } }
        if (tm.tools.length) { // #5423: provision the sandbox once (nested lockfiles, pytest) and re-probe before giving the lane up
          try {
            if (io.deps?.prepare) await io.deps.prepare({ wt, repoKey: depcacheNamespace({ repo, fallback: repoKey(cwd) }), env: toolchain?.env ?? undefined });
            if (tm.tools.includes("pytest") && io.runCommand) await io.runCommand({ command: "python3 -m pip install --user --quiet pytest", cwd: wt, timeoutMs: 180000, env: laneEnv() });
            tm = notOwned(toolMisses(await preflightValidates(frozen).catch(() => [])));
            ev({ event: "REMOTE_PROVISIONED", remaining: tm.tools });
          } catch { /* keep the original miss */ }
        }
        if (tm.tools.length) { // #5652: a recipe-backed tool is installed in this sandbox and re-probed before any host re-placement
          const inImage = tm.tools.filter((t) => manifestProvides(imageManifest, t)); // #6037: the image ships it; a miss is an image defect, never a recipe or generic install
          if (inImage.length) ev({ event: "REMOTE_TOOL_IMAGE_DEFECT", tools: inImage });
          const installable = tm.tools.filter((t) => !inImage.includes(t));
          const withRecipe = installable.filter(hasRecipe), noRecipe = installable.filter((t) => !hasRecipe(t));
          if (withRecipe.length && io.runCommand) {
            const ins = await installLaneTools(withRecipe, { run: (a) => io.runCommand({ command: a.command, cwd: wt, timeoutMs: a.timeoutMs, env: laneEnv() }), root: process.getuid?.() === 0 });
            ev({ event: "REMOTE_TOOLS_INSTALLED", tools: withRecipe, ok: ins.ok });
            if (!ins.ok) return await needsHuman(`Installing ${ins.tool} in the remote sandbox failed (execution.lane_tools recipe); not re-placed on the host. Install stderr tail:\n${ins.stderrTail}`, OUTCOME_CODES.ENV_TOOL_MISSING);
            tm = notOwned(toolMisses(await preflightValidates(frozen).catch(() => [])));
            ev({ event: "REMOTE_PROVISIONED", remaining: tm.tools });
          }
          if (noRecipe.length && tm.tools.some((t) => noRecipe.includes(t)) && io.runCommand) { // unclog: a generic pip/npm/apt install before any park
            const root = process.getuid?.() === 0, tried = [];
            for (const t of noRecipe.filter((x) => tm.tools.includes(x))) {
              const miss = (Array.isArray(rawMisses) ? rawMisses : []).find((m) => String(m?.tool) === t) ?? { kind: "command", tool: t };
              const shim = (o.hostCaps?.offloadWrappers ?? []).includes(t) && /^[A-Za-z0-9._-]+$/.test(t) // the sandbox is already where the wrapper sends work: run its argument directly
                ? [`${root ? "" : "sudo "}sh -c 'printf "#!/bin/sh\\nexec \\"\\$@\\"\\n" > /usr/local/bin/${t} && chmod +x /usr/local/bin/${t}'`] : null;
              for (const command of shim ?? genericInstallCommands(miss, { root })) {
                const r = await io.runCommand({ command, cwd: wt, timeoutMs: 600000, env: laneEnv() }).catch((e) => ({ rc: 1, stderr: String(e?.message ?? e) }));
                tried.push({ tool: t, kind: miss.kind, rc: r?.rc ?? 0 });
                process.stderr.write(`forgedock: generic install of ${t} (${miss.kind}) rc=${r?.rc ?? 0}${(r?.rc ?? 0) ? `: ${String(r?.output ?? r?.stderr ?? "").trim().split("\n").slice(-3).join(" | ").slice(0, 300)}` : ""}\n`); // lands in the lane log (dispatcher side)
              }
            }
            rawMisses = await preflightValidates(frozen).catch(() => []);
            tm = notOwned(toolMisses(rawMisses));
            ev({ event: "REMOTE_TOOLS_GENERIC", tried, remaining: tm.tools });
            if (tried.length) T.decisions.push(`Remote sandbox lacked ${tried.map((x) => `${x.tool} (${x.kind})`).join(", ")}: generic install ${tm.tools.length ? `left ${tm.tools.join(", ")} missing` : "provided them"}`);
          }
          if (noRecipe.length && tm.tools.some((t) => noRecipe.includes(t))) return await needsHuman(`Remote sandbox lacks ${noRecipe.join(", ")}, and no lane_tools recipe exists for ${noRecipe.length > 1 ? "them" : "it"}. Add it to \`execution.lane_tools\` in forge.yaml once a recipe exists, or add a recipe for ${noRecipe.join(", ")} in bin/pool/lane-tools.mjs (RECIPES). Known recipes: ${Object.keys(RECIPES).join(", ")}.`, OUTCOME_CODES.ENV_TOOL_MISSING, { toolNoRecipe: true }); // #5727: the orchestrator re-places it on the host without spending an attempt
        }
        if (tm.tools.length) {
          ev({ event: "REMOTE_TOOL_MISSING", tools: tm.tools, ids: tm.ids });
          return await needsHuman(`Remote sandbox lacks ${tm.tools.join(", ")}, which the frozen contract's validate command(s) ${tm.ids.join(", ")} need; the lane is re-placed on the host before the builder implements.`, OUTCOME_CODES.ENV_TOOL_MISSING);
        }
      }
      T.plan = [`contract ${hash}${lightDone ? " (derived, light lane)" : ""}`, `${frozen.requirements.length} requirement(s)`];
      { // #4392, #4505: next size on a budget recovery; #4587: a big L contract and an L recovery get extra turns
        const sz = recoverySize(laneSize({ contract: frozen, labels: (iss?.labels ?? []).map((l) => l?.name ?? l) }), recover);
        tb.setSize(sz, scaledExtra({ size: sz, contract: frozen, recover, base: (turnBudgets ?? {}).L ?? TURN_BUDGET_DEFAULTS.L }));
        { const ci = ceilingInfo(sz, { tokens: contextCeilingTokens, bySize: contextCeilingBySize, model: laneModel(), share: contextWindowShare }); laneCeiling = ci.ceiling; ceilingMeta = { source: ci.source, window: ci.window, share: ci.share }; } // #5346, #5829
        laneModelInfo = modelInfo(laneModel());
      }
      if (io.fs.write) { try { await io.fs.write(`${wt}/${CONTRACT_FILE}`, `${contractJson(frozen)}\n`); } catch { /* the prompt still names it */ } }
      // #4364: what `forgedock check` needs from the operator's forge.yaml (gitignored, so not in the worktree)
      let ciIn = null; // the required-check inputs of the CI-derived precheck jobs, so `forgedock check precheck` derives the same set (ciPrecheckPlan below)
      try {
        const cfg0 = o.precheck?.ci ?? parseCiPrecheckConfig(null), rb = String(defaults.find(Boolean) ?? "");
        if (cfg0.mode !== "off" && !isSplit && io.ciLocalPlan && io.requiredChecks) { // same gate as ciPrecheckPlan: no ci-local planner, no required-check reads
          ciRequired = Promise.resolve().then(() => io.requiredChecks(lane)).then((v) => v ?? null, () => null);
          const useRb = Boolean(rb) && rb !== lane;
          if (useRb) ciRelease = Promise.resolve().then(() => io.requiredChecks(rb)).then((v) => v ?? [], () => []);
          ciIn = { cfg: cfg0, lane, required: await ciRequired, ...(useRb ? { releaseBranch: rb, releaseRequired: await ciRelease } : {}) };
        }
      } catch { /* the CLI falls back to forge.yaml and the conservative job set */ }
      if (io.fs.write) { try { await io.fs.write(`${wt}/${CHECK_PLAN_FILE}`, `${JSON.stringify({ v: 1, base, mode: vcfg.mode, learned: learnedCommands, ...(ciIn ? { ci: ciIn } : {}), invariants: vcfg.invariants ?? [], maxMinutes: Number(o.precheck?.maxMinutes) > 0 ? Number(o.precheck.maxMinutes) : null, precheckTotalSeconds: vcfg.precheckTotalSeconds, precheckTimeoutSeconds: vcfg.precheckTimeoutSeconds })}\n`); } catch { /* the CLI falls back to forge.yaml */ } }
      let abShare = routingCfg.largeAb; // #6312: `auto` resolves the repo's live share once per recompute window (never per lane); the share used rides on BUILDER_ROUTE
      if (routingCfg.largeAbAuto && routingCfg.mode === "on" && routingCfg.tier === "auto") {
        try {
          const rs = resolveAutoShare({ runsDir: dir, stateDir: o.abScaleDir ?? join(dir, "..", "ab-scale"), repo, bounds: routingCfg.largeAbAuto, now: now() });
          abShare = rs.share;
          if (rs.changed) {
            const d = rs.decision, rec = { event: "AB_SCALE", old_share: d.prev, new_share: d.share, action: d.action, reason: d.reason, mid: d.mid, top: d.top, min: routingCfg.largeAbAuto.min, max: routingCfg.largeAbAuto.max };
            ev(rec); await emit(rec);
            T.decisions.push(`FORGE:DECISION builder A/B share ${d.prev} -> ${d.share} (${d.action}): ${d.reason}`);
          }
        } catch { abShare = routingCfg.largeAbAuto.start; }
      }
      const routeIssue = { title: iss.title, labels: iss.labels ?? [], namedFiles: namedPaths(iss.body ?? ""), prior: !!(resumed || salvagedRef || recover) };
      let ctxDec = null; // #6423: the contextual router decides only for a large non-risk lane (the lanes the A/B covers); shadow logs it and keeps the current share
      if (routingCfg.largeAbContextual && routingCfg.mode === "on" && routingCfg.tier === "auto") {
        try {
          const r0 = routeBuilder({ contract: frozen, riskPaths, cfg: { ...routingCfg, largeAb: 0 }, topModel: builderModel, issue: routeIssue, seed: `${repo}#${issue}` });
          if (r0.class === "large") {
            ctxDec = decideContextual({ outcomes: readOutcomes(dir, repo), context: contextOf({ repo, cls: r0.class, title: iss.title, labels: iss.labels }), seed: `${repo}#${issue}`, now: now(), cfg: routingCfg.largeAbContextual });
            ctxKind = ctxDec.context.kind;
            if (routingCfg.largeAbContextual.mode === "on") abShare = ctxDec.arms.mid;
          }
        } catch { ctxDec = null; /* the router never fails a lane: the current policy routes */ }
      }
      route = floorRoute(routeBuilder({ contract: frozen, riskPaths, cfg: { ...routingCfg, largeAb: abShare }, topModel: builderModel, issue: routeIssue, seed: `${repo}#${issue}` }), preRoute, builderModel); // #4394; #5810: an issue risk signal floors it at top
      try {
        const live = !!(ctxDec && routingCfg.largeAbContextual.mode === "on" && route.arm);
        const dec = live ? contextualDecision(ctxDec, { live: true }) : builderTierDecision(route, abShare, `${repo}#${issue}`); decisionLog.push(dec); ev(dec); await emit(dec);
        if (ctxDec && !live) { const sh = contextualDecision(ctxDec); decisionLog.push(sh); ev(sh); await emit(sh); }
      } catch { /* #6421: the decision log never fails a lane */ }
      {
        const rec = { event: "BUILDER_ROUTE", mode: route.mode, class: route.class, tier: route.tier, model: route.model ?? "default", risk: route.risk, ...(route.arm ? { arm: route.arm, large_ab: abShare, ...(routingCfg.largeAbAuto ? { large_ab_auto: true } : {}) } : {}), ...(route.pre ? { pre_tier: route.pre.tier, pre_class: route.pre.class, change: route.change } : {}), ...(route.floor ? { floor: route.floor } : {}) };
        ev(rec); await emit(rec);
        T.decisions.push(`Builder routed to the ${route.tier} tier (${route.class}; ${route.model ?? "CLI default"})`);
      }
      if (!isSplit && !adoptPr && io.sequenceReserveBuild) { // #5235: reserve numbers / versions before the builder picks them from its stale snapshot
        const rs = await io.sequenceReserveBuild({ cwd: wt, base, lane, repo, issue, deliverables: frozen?.deliverables ?? [], versioned: o.sequenceVersioned ?? [] }).catch(() => []);
        seqBuildNote = sequenceBuildRule(rs);
        if (rs.length) { ev({ event: "SEQUENCE_RESERVED", reservations: rs }); T.decisions.push(`Sequence numbers reserved at build start: ${rs.map((r) => `${r.cls ?? r.dir}=${r.numbers.join(",")}`).join("; ")}`); }
      }
      stampHash = hash; // #5333
      frozenPreserve = frozen?.preserve ?? null;
      await claimSurfaceSlots(frozen); // #5340: the full and recovered paths reach the builder here with the contract settled
      if (!ctxPack && packP) ctxPack = await packP.catch(() => null); // #5434: a pack that missed the plan wait still reaches the build
      const openPaths = (frozen?.deliverables ?? []).map((d) => d?.path); // #5347: facts for the build's opening batch
      const openMap = io.runCommand ? await readTestMapAtRef(git, base).catch(() => null) : null;
      const implementPrompt = builderImplementPrompt(vcfg.mode, tcOpts()) + probesBlock() + seqBuildNote + buildOpeningNote({ paths: openPaths, tests: selectCommands(openMap, openPaths), packFiles: ctxCfg.mode === "on" ? ctxPack?.files : [] }) + hotspotBuildRule(hotFacts) + enumeratingBuildRule(enumList) + invariantsBuildRule(vcfg.invariants) + exploreBuildRule(exploreCfg) + uiBuildRule(uiOn = uiOn || uiChanged(dgFiles).length > 0, designConfig) + designGateNote(designRoute) + generatorNote(surfaceClaim?.generated) + (planned ? "" : (fromCheckpoint ? CONTINUE_NOTE : RERUN_NOTE).replace("BASE", lane)) + (salvagedRef ? SALVAGE_NOTE.replaceAll("REF", salvagedRef) : "") + recoverNote() + (planned ? bindNote : resumeNote + decisionsNote);
      liveKeys = ["implementation"];
      { const f = await gateBuild(toolFiles()); if (f) return f; } // #5434, #5804: resumed or frozen lanes skip the plan
      stage = "implement"; phaseLedger.enter("implement");
      let buildPrompt = implementPrompt, noCeiling = false, buildResume = planned ? sessionId : null;
      if (!lightDone && buildResume) { // #5812: a planning session above the hand-off bound is not resumed: the build starts fresh from a bounded digest
        const ho = routeHandoff({ planTokens: planSession?.endTokens ?? null, bound: routeHandoffTokens, ceiling: laneCeiling });
        if (ho.digest) {
          const digest = routeDigestPrompt({ contract: frozen, read: planSession?.read ?? [], buildReads: buildReadsOf(planSession?.text), planTokens: ho.planTokens, ...await restartFacts(), maxBytes: ho.digestBytes });
          buildPrompt = implementPrompt + digest; buildResume = null;
          T.decisions.push(`Route hand-off: the planning session ended at ${ho.planTokens} context tokens (bound ${ho.bound}); the build starts fresh from a ${Buffer.byteLength(digest)}-byte digest instead of resuming it`);
        }
        const rec = { event: "ROUTE_HANDOFF", mode: ho.digest ? "digest" : "resume", split_plan: splitPlan === true, plan_tokens: ho.planTokens, bound: ho.bound, ...(ho.digest ? { digest_bytes: Buffer.byteLength(buildPrompt) - Buffer.byteLength(implementPrompt) } : {}), pack_bytes: ctxPack?.bytes ?? null, lane_profile: laneProfile.name };
        ev(rec); await emit(rec);
      }
      if (!lightDone) { // #5346: a session certain to restart is narrowed (or, when the named files alone exceed the ceiling, left uncapped) before it starts
        const pred = predictRestart({ ceiling: laneCeiling, promptBytes: Buffer.byteLength(buildPrompt), fileBytes: await namedFileBytes(frozen) });
        if (pred.predicted) {
          buildPrompt = buildPrompt.replace(exploreBuildRule(exploreCfg), "") + NARROW_NOTE;
          noCeiling = pred.certain;
          ev({ event: "CONTEXT_PREDICT", estimate_tokens: pred.estimate, ceiling: pred.ceiling, certain: pred.certain });
          T.decisions.push(`Build predicted to restart (about ${pred.estimate} of ${pred.ceiling} context tokens at start): context narrowed${pred.certain ? "; the named files alone exceed the ceiling, so this build runs without it" : ""}`);
        }
        await builder(++attemptN, buildPrompt, buildResume, true, undefined, { trigger: "build", noCeiling });
      }
      stage = "fix"; // later builder rounds fix precheck, CI, structure, docs or conformance findings
      result = await readResult();
      if (carriedPasses.length && result && io.fs.write) { // #5331: a validate id that passed on this same head is not re-run: its row is carried, marked
        const headNow = String(await git(["rev-parse", "HEAD"]).catch(() => "")).trim(), rows = Array.isArray(result.validation) ? result.validation : [];
        const carry = carriedPasses.filter((x) => x.head === headNow && !rows.some((r) => r?.id === x.id) && (frozen?.validate ?? []).some((v) => v.id === x.id));
        if (carry.length) {
          result = { ...result, validation: [...rows, ...carry.map((x) => ({ id: x.id, command: x.command, exit: 0, carried: true }))] };
          try { await io.fs.write(`${wt}/${RESULT_FILE}`, `${JSON.stringify(result)}\n`); T.decisions.push(`Validate result(s) ${carry.map((x) => x.id).join(", ")} carried from an earlier run: passed on this same head`); } catch { /* the gate reads what is on disk */ }
        }
      }
      if (!thinGated) { // #6768: the thin lane's probe loop already ran the checks below; its builder wrote no matrix
      { // #4374: the builder's self-review against the shared rubric, log only
        const sr = readSelfReview(result);
        if (sr) ev(sr.state === "present" ? { event: "SELF_REVIEW", answers: sr.items.length, no: sr.no } : { event: "SELF_REVIEW_MISSING", state: sr.state });
      }
      // #4364: a builder that writes fixed without a green `forgedock check` on its final tree; recorded, never a failure
      if (result?.status === "fixed") { const state = await selfCheckNow(); if (state !== "green") ev({ event: "SELF_CHECK_MISSING", state }); }
      await syncPreflight();
      // The builder reported done without running `forgedock conformance check`: the engine runs the same preflight before the post-hand-off
      // conformance check and resumes the builder once with its exact output (cheaper than a full conformance round).
      if (result?.status === "fixed" && sessionId && !preflightSum.preflight_ran && !isSplit && typeof io.conformancePreflight === "function") {
        let pf = null;
        try { pf = await io.conformancePreflight({ wt, base }); } catch (e) { ev({ event: "CONFORMANCE_PREFLIGHT", by: "engine", ok: null, error: String(e?.message ?? e).slice(0, 300) }); }
        if (pf) {
          const failures = Array.isArray(pf.failures) ? pf.failures : [];
          ev({ event: "CONFORMANCE_PREFLIGHT", by: "engine", ok: pf.ok === true, failing: failureIds(failures), codes: [...new Set(failures.map((f) => f.code).filter(Boolean))].sort() });
          if (pf.ok !== true && failures.length) {
            T.decisions.push(`The builder reported done without running \`forgedock conformance check\`; the engine ran it (${failures.length} finding(s)) and resumed the builder once with the exact output`);
            const withExact = (prompt) => `${prompt}\n\nThe engine ran \`forgedock conformance check\` on your final tree because you did not. Its exact output:\n\n${capText(String(pf.text ?? ""), 8000)}`;
            await fixRound("conformance", withExact(conformanceResumePrompt(failures, vcfg.mode, lane)), failures, "conformance", failureLog(failures));
            result = (await readResult()) ?? result;
            await syncPreflight();
          }
        }
      }
      // The builder reported done without a clean `forgedock check precheck` on this tree: the engine runs the same command set once, here, and resumes
      // the builder with the exact output, so a precheck failure is fixed in the first session instead of a separate precheck fix round (the engine's own
      // precheck below stays authoritative). A self-check that ran clean on this exact tree (worktree fingerprint) is not run again.
      if (result?.status === "fixed" && sessionId && !isSplit && typeof io.precheckSelfCheck === "function") {
        const fp = await worktreeFingerprint({ git, base }).catch(() => null);
        if (!precheckCleanOnTree(preflightEvents, fp)) {
          let pc = null;
          try { pc = await heavyStep("precheck", () => io.precheckSelfCheck({ wt, base })); } catch (e) { ev({ event: PRECHECK_SELFCHECK_EVENT, by: "engine", ok: null, error: String(e?.message ?? e).slice(0, 300) }); }
          if (pc) {
            const failing = Array.isArray(pc.failing) ? pc.failing : [];
            ev({ event: PRECHECK_SELFCHECK_EVENT, by: "engine", ok: pc.ok === true, builder_ran: Boolean(precheckSum?.precheck_preflight_ran), ran: (pc.ran ?? []).slice(0, 40), failing_commands: failing.map((f) => f.command).slice(0, 20), ...(pc.fingerprint ? { fingerprint: pc.fingerprint } : {}) });
            if (pc.ok !== true && failing.length) {
              T.decisions.push(`The builder reported done without a clean \`forgedock check precheck\`; the engine ran it (${failing.length} failing command(s)) and resumed the builder once with the exact output`);
              await fixRound("precheck", `${precheckFailurePrompt(capLogsEv(failing.map((f) => ({ ...f, log: f.output }))).map((f) => ({ command: f.command, rc: f.rc, output: f.log ?? f.output })), vcfg.mode)}\n\nThe engine ran \`forgedock check precheck\` on your final tree because you did not run it clean; the output above is exact. Run it again yourself until it passes.`, [], "precheck", failing.map((f) => `${f.command}\n${f.output ?? ""}`).join("\n"));
              result = (await readResult()) ?? result;
            }
          }
        }
      }
      let matrixReplaced = false; // #6714: verify.probes enforce: FORGE:VERIFY stands in for the hand-off matrix refusal below
      const vMode = parseProbesMode(o.verify?.probes);
      if (result?.status === "fixed" && sessionId && !isSplit && !adoptPr && probesState?.probes && vMode !== "off" && io.runCommand) { // #6714: tester probes base and head; only `fail` costs a round
        const tmp = runTmp ?? process.env.TMPDIR ?? "/tmp", baseDir = `${tmp}/verify-base-${issue}`, scratch = `${tmp}/verify-scratch-${issue}`;
        try {
          mkdirSync(scratch, { recursive: true });
          const prepared = await prepareEnv({ git, baseRef: base, baseDir, prepareDeps: io.deps?.prepare ? (d) => io.deps.prepare({ wt: d, repoKey: depcacheNamespace({ repo, fallback: repoKey(cwd) }), env: toolchain?.env ?? undefined }) : null });
          const vs = await verifyStage({ mode: vMode, probes: probesState.probes, requirements: frozen?.requirements ?? [], budget: parseBudget(o.verify?.budget), env: { ...prepared, headDir: wt }, scratch, now,
            tester: async ({ prompt }) => (await callRunner({ role: "tester", issue, cwd: scratch, model: reviewerModel, resume: null, system: TESTER_RUN_SYSTEM, prompt }))?.text,
            post: (m, b) => post(m, b), ev,
            diffFor: () => git(["diff", `${base}...HEAD`, "--", ".", `:!${LEAN_DIR}`]).then(String).catch(() => ""),
            builderRound: async (report) => { // kind verify resumes the builder with the report; TRIGGERS has no verify entry
              await fixRound("verify", `${report}`, [], "conformance", report);
              result = (await readResult()) ?? result;
            } });
          matrixReplaced = vs.replaced;
          if (vs.env && !vs.env.ok) T.anomalies.push(`Acceptance probes could not run: ${vs.env.code} (base environment did not come up); no builder round`);
          else if (vs.results.length) T.decisions.push(`Acceptance probes (${vMode}): ${vs.results.map((r) => `${r.requirement}=${r.verdict}`).join(", ")}${vs.rounds ? `; ${vs.rounds} builder round(s)` : ""}`);
        } catch (e) { ev({ event: "VERIFY_FAILED", error: String(e?.message ?? e).slice(0, 200) }); }
        finally { await git(["worktree", "remove", "--force", baseDir]).catch(() => {}); }
      }
      let prefilledRows = [];
      if (result?.status === "fixed" && sessionId && !isSplit && !adoptPr && frozen && !result.amendments?.length) { // #6692: the engine fills file:line and test cells it can derive before any matrix round
        try {
          const pre = prefillMatrix({ contract: frozen, result, diff: String(await git(["diff", "-U0", `${base}...HEAD`])) });
          if (pre.filled.length) { await io.fs.write(`${wt}/${RESULT_FILE}`, JSON.stringify(pre.result, null, 1)); result = pre.result; prefilledRows = pre.filled; ev({ event: "HANDOFF_MATRIX_PREFILLED", by: "engine", rows: pre.filled, unresolved: pre.unresolved }); }
        } catch (e) { ev({ event: "HANDOFF_MATRIX_PREFILLED", by: "engine", error: String(e?.message ?? e).slice(0, 300) }); }
      }
      let matrixResumed = false;
      if (result?.status === "fixed" && sessionId && !result.amendments?.length) { // #5345: a red self-check on the final tree is fixed before any reviewer runs
        let rec = null; try { rec = JSON.parse(await io.fs.read(`${wt}/${SELF_CHECK_FILE}`)); } catch { /* none recorded */ }
        const red = (await selfCheckNow()) === "red" ? selfCheckFailures(rec) : [];
        if (prefilledRows.length) for (let k = red.length - 1; k >= 0; k--) if (red[k].code === CONFORMANCE_MATRIX_EMPTY && prefilledRows.includes(String(red[k].detail).split(":")[0])) red.splice(k, 1); // #6692: a row the engine just closed is not red
        if (red.length) ev({ event: "SELF_CHECK_RED", codes: red.map((f) => f.code) });
        if (red.some((f) => f.code === CONFORMANCE_MATRIX_EMPTY)) matrixResumed = true;
        if (red.some((f) => f.code === CONFORMANCE_MATRIX_EMPTY)) ev({ event: "HANDOFF_MATRIX_EMPTY", rows: red.filter((f) => f.code === CONFORMANCE_MATRIX_EMPTY).map((f) => String(f.detail).split(":")[0]) }); // R2: handoff refused until every requirement row is closed
        if (red.length) await fixRound("conformance", conformanceResumePrompt(red, vcfg.mode, lane), red, "conformance", failureLog(red));
        if (red.length) result = (await readResult()) ?? result;
      }
      if (result?.status === "fixed" && sessionId && !isSplit && !adoptPr && frozen && !matrixReplaced) { // R2 (#4149): the implement-done hand-off is refused while any requirement -> file:line -> test row is empty
        const evTexts = new Map(); const loadEvidence = async () => { evTexts.clear(); for (const f of evidenceFiles(result)) { try { evTexts.set(f, String(await io.fs.read(`${wt}/${f}`))); } catch { /* unreadable: unresolved */ } } }; // #6737: evidence is read through io.fs, not the host filesystem
        const empty = () => preflightFindings({ contract: frozen, result, readFile: (f) => { if (!evTexts.has(f)) throw new Error("ENOENT"); return evTexts.get(f); } }).filter((f) => f.code === CONFORMANCE_MATRIX_EMPTY && f.kind !== "requirement_no_status"); // a row with no status at all keeps its own targeted resume and park (#6058) in the conformance check below
        await loadEvidence(); let rows = empty();
        if (rows.length && !matrixResumed) { // not already resumed by the self-check round above: resume once
          ev({ event: "HANDOFF_MATRIX_EMPTY", rows: rows.map((f) => String(f.detail).split(":")[0]), resumed: true });
          await fixRound("conformance", conformanceResumePrompt(rows, vcfg.mode, lane), rows, "conformance", failureLog(rows));
          result = (await readResult()) ?? result;
          if (result?.status === "fixed") await loadEvidence(); rows = result?.status === "fixed" ? empty() : [];
        }
        if (rows.length) return await needsHuman(`The builder reported done with ${rows.length} empty requirement row(s) after a resume; the engine refuses the hand-off.\n\n${rows.map((f) => `- ${f.detail}`).join("\n")}`, OUTCOME_CODES.CONFORMANCE_OMISSION);
      }
      } // end !thinGated
      {
        const blocked = await endIfBlocked();
        if (blocked) return blocked;
      }
      files = await changedFiles();
      if (!files.length) return await needsHuman(`Builder made no commit${result ? ` (status "${result.status}")` : " and wrote no result.json"}.\n\n${result?.summary ?? ""}`, OUTCOME_CODES.BUILDER_NO_COMMIT);
      await recheckStages(["implementation"]); // #5333
      await flushStages(result, ["implementation"]);
      T.implement = [`${files.length} file(s)`, branch];
      T.decisions.push(`Builder verdict: ${result?.status ?? "none"}`);
    }

    phaseLedger.enter("precheck");
    // ---- 3a. declared check commands (#4240): the repo's own cheap gates (forge.yaml learned.test_commands), run locally in
    // the worktree before review and PR; no Actions minutes. A failure goes back to the builder in-session (#4149), up to
    // verify.max_rounds; a round with no commit or exhausted rounds is an anomaly, not a stop: CI stays the gate.
    let checkCommandsFailing = false; // #4273: a failed gate triggers the reviewer
    // #4272: an optional .forge/test-map.json picks the commands for the changed files; no map or no match keeps the list.
    // #4297: its commands run, so the map comes from the base ref (else the operator's checkout), never the lane worktree
    const testMap = io.runCommand ? (await readTestMapAtRef(git, base)) ?? (await readTestMap([cwd], io.fs?.read)) : null;
    // #4331: a learned command the map covers runs only when its globs match a changed file; unmapped ones always run (#4315)
    // #5820: the PR's required CI jobs (scripts/ci-local plan, heavy jobs CI-only) join the round as derived commands
    const ciCfg = o.precheck?.ci ?? parseCiPrecheckConfig(null);
    let ciDerived = new Map(); // command -> {job, name, why, steps}
    const ciGaveUp = new Set(); // jobs found unrunnable in an earlier round: recorded once, not rerun
    const ciAttest = { head: null, rows: [], gaps: [], parity: [] }; // #6109: what the last green precheck proved, per required context
    async function ciPrecheckPlan(round) {
      ciDerived = new Map();
      if (ciCfg.mode === "off" || isSplit || !io.ciLocalPlan || !io.fs?.write) return [];
      const t0p = now();
      // the required-check lookups start now and overlap deriveCiPrecheck's plan build (one await for all three)
      if (ciRequired === undefined) ciRequired = Promise.resolve().then(() => io.requiredChecks?.(lane)).then((v) => v ?? null, () => null);
      // #6049: the release branch's required checks (the integration target's CI) join the lane's pre-PR set
      const releaseBranch = String(defaults.find(Boolean) ?? "");
      const useRelease = Boolean(releaseBranch) && releaseBranch !== lane;
      if (useRelease && ciRelease === undefined) ciRelease = Promise.resolve().then(() => io.requiredChecks?.(releaseBranch)).then((v) => v ?? [], () => []);
      const p = await deriveCiPrecheck({ buildPlan: io.ciLocalPlan, required: ciRequired, releaseRequired: useRelease ? ciRelease : null, releaseBranch: useRelease ? releaseBranch : "", cfg: ciCfg, wt, base, lane, files, perCommandMs: vcfg.precheckTimeoutSeconds * 1000, writeFile: (rel, text) => io.fs.write(`${wt}/${rel}`, text), skipJobs: ciGaveUp });
      { const ms = Math.max(0, now() - t0p); precheckPlanMs += ms; phaseLedger.addStep("precheck", "ci_plan", ms); } // the lead of the round, in the ledger's precheck steps
      for (const c of p.commands) ciDerived.set(c.command, c);
      ciAttest.gaps = p.laneGaps ?? []; ciAttest.parity = p.parity ?? [];
      if (useRelease && p.parity?.length) {
        ev({ event: "CI_PRECHECK_PARITY", round, release: releaseBranch, gaps: p.parity });
        const { acknowledged, remaining } = splitParityGaps({ gaps: p.parity, accepted: o.precheck?.parity?.accepted, noLocalCi: o.precheck?.parity?.noLocalCi }); // #6481
        if (acknowledged.length) ev({ event: "CI_PRECHECK_PARITY_ACKNOWLEDGED", round, release: releaseBranch, gaps: acknowledged });
        if (!round) {
          const issues = remaining.length ? await reportParityGaps({ ghc, repo, release: releaseBranch, gaps: remaining, log: (d) => ev({ event: "CI_PRECHECK_PARITY_DEDUPE_UNVERIFIED", round, release: releaseBranch, ...d }) }) : [];
          if (acknowledged.length) T.decisions.push(`Lane-check parity gap(s) vs ${releaseBranch} acknowledged by forge.yaml: ${acknowledged.map((g) => g.context).join(", ")}`);
          if (remaining.length) T.decisions.push(`Lane-check parity gap(s) vs ${releaseBranch}: ${remaining.map((g) => g.context).join(", ")}${issues.length ? ` (filed ${issues.map((n) => `#${n}`).join(", ")})` : ""}`);
        }
      }
      ev({ event: "CI_PRECHECK_PLAN", round, source: p.source, ...(p.note ? { note: p.note } : {}), commands: p.commands.map(({ job, name, workflow, kind, why, steps, command }) => ({ job, name, workflow, kind, why, steps, command })), skipped: p.skipped, unrunnable: p.unrunnable });
      if (!round) T.decisions.push(`CI precheck (${p.source}): ${p.commands.length ? p.commands.map((c) => `${c.name} (${c.why})`).join(", ") : "no job to run locally"}${p.unrunnable.length ? `; unrunnable: ${p.unrunnable.map((u) => `${u.name}: ${u.reason}`).join("; ")}` : ""}`);
      return p.commands.map((c) => c.command);
    }
    // #6107: a ci.red recovery must not judge a stale tree: the base's current head is merged in before any check runs. A conflict
    // the engine cannot resolve deterministically ends base.conflict (recoverable), never ci.red for a branch that is only behind.
    // #6153: the same sync runs for an env.tool_missing recovery, and once more when a precheck round fails on a branch that is behind
    // its base (the base may have fixed the failing guard script): the lane's own stale copy of a check never decides a verdict.
    let precheckBaseSynced = false;
    const syncBaseForChecks = async (why, { parkOnConflict = false } = {}) => { // -> {ended} (a terminal result), {merged: true} (rerun the checks) or {merged: false}
      if (precheckBaseSynced || isSplit || !io.runCommand) return { merged: false };
      try { await git(["fetch", "origin", lane]); } catch { /* offline: the local ref */ }
      const behind = Number(String(await git(["rev-list", "--count", `HEAD..${base}`]).catch(() => "0")).trim()) || 0;
      if (behind <= 0) return { merged: false };
      precheckBaseSynced = true;
      let merged = true, conflicted = [];
      try { await git(["merge", "--no-edit", base]); } catch { merged = false; conflicted = String(await git(["diff", "--name-only", "--diff-filter=U"]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean); }
      if (!merged && conflicted.length) {
        const bm = o.baseMerge, cr = io.conflictResolve && bm && Object.values(bm).some((v) => v?.length) ? await io.conflictResolve({ cwd: wt, files: conflicted, cfg: bm }).catch(() => null) : null;
        if (cr?.resolved?.length && !(cr.remaining ?? []).length) { try { await git(["commit", "--no-edit"]); merged = true; } catch { /* abort below */ } }
        if (!merged) { // first-failure sync: a conflict falls back to the old path (builder fix round, PR-time base-sync resolves it); a recovery lane parks base.conflict (#6107)
          await git(["merge", "--abort"]).catch(() => {});
          ev({ event: "RECOVERY_BASE_SYNC", base, behind, result: "conflict", why, files: conflicted.slice(0, 20) });
          if (parkOnConflict) return { ended: await needsHuman(`The branch conflicts with ${base} in ${conflicted.slice(0, 20).join(", ")}; the checks were not judged on the stale tree (a conflicting base is not a check failure); nothing merged.`, OUTCOME_CODES.BASE_CONFLICT) };
          T.anomalies.push(`Base-sync before the checks hit a conflict with ${base} in ${conflicted.slice(0, 20).join(", ")}; checks judged on the branch as it is, the PR-time base-sync resolves it`);
          return { merged: false };
        }
      } else if (!merged) { await git(["merge", "--abort"]).catch(() => {}); T.anomalies.push(`Base-sync before the checks could not merge ${base} (${behind} commit(s) behind, no conflict files); checks judged on the branch as it is`); return { merged: false }; }
      ev({ event: "RECOVERY_BASE_SYNC", base, behind, result: "merged", why });
      T.decisions.push(`Merged ${base} (${behind} commit(s) behind) ${why}`);
      files = await changedFiles();
      return { merged: true };
    };
    if ((recover?.code === OUTCOME_CODES.CI_RED || recover?.code === OUTCOME_CODES.ENV_TOOL_MISSING) && !isSplit && io.runCommand) {
      const sy = await syncBaseForChecks("before the recovery's first check run", { parkOnConflict: true }); if (sy.ended) return sy.ended;
    }
    let ciCommands = thinGated ? [] : await ciPrecheckPlan(0); // #6768: a thin lane runs no pre-PR check rounds
    // #6558: the tests that import a changed file ride the same round (budget, timeout, builder fix round); cached per changed-file set
    let affectedKey = null, affected = { commands: [] };
    const affectedNow = () => {
      const key = files.join("\0");
      if (key !== affectedKey) {
        affectedKey = key; affected = affectedCommands({ cwd: wt, changed: files.filter((f) => !f.startsWith(".forge-lean/")), covered: [...learnedCommands, ...ciCommands] });
        if (affected.commands.length) T.decisions.push(`Pre-PR checks add ${affected.tests.length} test file(s) importing the change (${affected.commands.length} command(s)${affected.dropped ? `; ${affected.dropped} farther importers left to CI` : ""})`);
      }
      return affected.commands;
    };
    const unrunnableCmds = new Set(); // #6693: checks the environment cannot run (collection probe or a rc 4/5 result): no builder round
    const pickChecks = () => planPrecheck({ testMap, files, learned: [...learnedCommands, ...ciCommands, ...affectedNow()].filter((c) => !unrunnableCmds.has(c)), maxMinutes: o.precheck?.maxMinutes, verify: vcfg });
    let picked = pickChecks();
    // #4270: the last result of each deterministic gate, as computed below; only reportVerify (verify.check_run) reads it
    const verifyFacts = { commands: null, structure: null, undeclaredEdges: [], docs: null, precheck: null, amendments: [], hotspots: false };
    if (picked.source !== "learned") T.decisions.push(`Pre-PR checks selected from ${TEST_MAP_FILE}: ${picked.selected} of ${testMap.entries.length} entries${learnedCommands.length ? `, plus ${learnedCommands.length - picked.dropped.length} learned` : ""}${picked.dropped.length ? `; ${picked.dropped.length} mapped learned command(s) not matching the changed files left to CI` : ""}`);
    // #6694: a sparse tree leaves out tracked files >= sparseMaxKb; a check that reads one gets it fetched (the command, the script it runs, or the failure output names it)
    const materializeFor = async (cmds, output = "") => {
      if (!sparse) return false;
      const texts = [...cmds, output];
      for (const c of cmds) for (const tok of String(c).split(/\s+/)) { try { const f = join(wt, tok.replace(/^\.\//, "")); if (tok && existsSync(f) && statSync(f).isFile() && statSync(f).size < 262144) texts.push(readFileSync(f, "utf8")); } catch { /* unreadable: the command text alone */ } }
      const added = await materializeExcluded(io.git, { wt, texts });
      if (added.length) { ev({ event: "SPARSE_MATERIALIZED", paths: added.slice(0, 20) }); T.decisions.push(`Sparse worktree: ${added.length} left-out tracked file(s) the checks read were fetched: ${added.slice(0, 5).join(", ")}`); }
      return added.length > 0;
    };
    if (picked.commands.length && io.runCommand && !thinGated) {
      precheckRan = true;
      // #6106: dependencies for every package the checks touch are prepared before the checks run; a missing tool afterwards is env, not ci.red
      let depsReprovisioned = false;
      const flakeReran = new Set();
      const pyModTried = new Set(); // #6138
      let precheckSigs = null; // #6693
      const reprovisionDeps = async (why) => {
        if (depsReprovisioned || !io.deps?.prepare) return false;
        depsReprovisioned = true;
        try { const rp = await io.deps.prepare({ wt, repoKey: depcacheNamespace({ repo, fallback: repoKey(cwd) }), env: toolchain?.env ?? undefined }); depResults = Array.isArray(rp) ? rp : depResults; } catch { /* the check result below says what is still missing */ }
        ev({ event: "PRECHECK_DEPS_PREPARED", why });
        return true;
      };
      if (picked.commands.some((c) => /\bpy\.?test\b/.test(c))) await reprovisionDeps("declared python test dependencies, once before the first precheck"); // #6693: from the lockfile, not one module per failed round
      { // #6693: a collection-only probe decides runnability before the first builder round; a usage/collection error is environment, the check is left to CI
        const probes = picked.commands.map((command) => ({ command, probe: collectProbe(command) })).filter((x) => x.probe);
        if (probes.length) {
          const runs = await heavyStep("precheck", async () => { const out = []; for (const x of probes) { try { out.push(await io.runCommand({ command: x.probe, cwd: wt, timeoutMs: Math.min(60000, vcfg.precheckTimeoutSeconds * 1000), env: laneEnv() })); } catch { out.push({ rc: 1 }); } } return out; });
          const bad = probes.filter((x, i) => isUnrunnableCheck({ command: x.probe, rc: runs[i]?.rc, output: runs[i]?.output }));
          if (bad.length) {
            for (const x of bad) unrunnableCmds.add(x.command);
            ev({ event: "PRECHECK_UNRUNNABLE", code: ENV_UNRUNNABLE, phase: "probe", commands: bad.map((x) => x.command) });
            if (flowLane) { const sw = flowLane.switchTo("env_unrunnable", bad.map((x) => x.command).join("; ")); if (sw) ev(sw); } // #6724
            T.anomalies.push(`${ENV_UNRUNNABLE}: collection probe failed in this environment (not a code failure); left to CI: ${bad.map((x) => `\`${x.command}\``).join(", ")}`);
            picked = pickChecks();
          }
        }
      }
      { const unprepared = packageDirsMissingDeps(picked.commands, (rel) => existsSync(join(wt, rel))); if (unprepared.length) await reprovisionDeps(`no node_modules in ${unprepared.join(", ")}`); }
      await materializeFor(picked.commands);
      for (let round = 0; ; round++) {
        await renew();
        if (round) { ciCommands = await ciPrecheckPlan(round); picked = pickChecks(); }
        const precheckCommands = picked.commands;
        // #4318/#4331: one round has a total budget (lean.precheck.max_minutes, else verify.precheck_total_seconds); the
        // commands run concurrently up to the host worker cap; the rest are deferred to CI, not failed. #4344: one heavy
        // slot per running command, and the worker cap is divided among them (FORGE_HOST_PARALLELISM = floor(N / k))
        const totalMs = picked.budgetMs;
        const parallelism = Number(verifyParallelism()) || 1;
        let workers = 1;
        const round$ = await runChecks({ commands: precheckCommands, parallelism, budgetMs: totalMs, perCommandMs: picked.perCommandMs, now,
          acquire: () => heavyAcquire("precheck"),
          run: ({ command, timeoutMs, workers: share }) => { workers = share; const env = laneEnv(); return io.runCommand({ command, cwd: wt, timeoutMs, env: env.FORGE_HOST_PARALLELISM ? { ...env, FORGE_HOST_PARALLELISM: String(share) } : env }); } });
        const { deferred } = round$;
        // #5820: a derived CI job that could not run (ci-local degraded, timeout, no tool) is recorded, never a fix round
        const ciRows = round$.results.filter((x) => ciDerived.has(x.command)).map((x) => ({ x, c: ciDerived.get(x.command), out: ciPrecheckOutcome(x) }));
        const ciSkip = new Set(ciRows.filter((r) => r.out.status === "unrunnable" || r.out.status === "deferred").map((r) => r.x.command));
        const results = round$.results.filter((x) => !ciSkip.has(x.command));
        if (ciDerived.size) {
          const ciDeferred = deferred.filter((c) => ciDerived.has(c)).map((c) => ({ job: ciDerived.get(c).job, name: ciDerived.get(c).name, status: "deferred-to-ci", reason: "precheck budget reached" }));
          const rows = [...ciRows.map(({ x, c, out }) => ({ job: c.job, name: c.name, status: out.status, rc: x.rc, ms: x.ms, ...(out.reason ? { reason: out.reason } : {}) })), ...ciDeferred];
          ciAttest.rows = [...ciRows.map(({ c, out }) => ({ job: c.job, name: c.name, contexts: c.contexts ?? [], steps: c.steps, status: out.status })), ...ciDeferred.map((d) => ({ ...d, contexts: [...ciDerived.values()].find((c) => c.job === d.job)?.contexts ?? [] }))];
          ev({ event: "CI_PRECHECK_RESULT", round, green: rows.every((r) => r.status !== "fail"), results: rows });
          for (const r of rows.filter((y) => y.status === "unrunnable" || y.status === "deferred")) { ciGaveUp.add(r.job); T.anomalies.push(`CI precheck job ${r.name} ${r.status} locally (${r.reason}); left to CI`); }
        }
        precheckMs += round$.ms; phaseLedger.addStep("precheck", "checks", round$.ms); precheckDeferred += deferred.length;
        if (deferred.length) T.anomalies.push(`deferred-to-ci: pre-PR check budget ${totalMs / 1000} s reached; left to CI: ${deferred.map((c) => `\`${c}\``).join(", ")}`);
        let { failed, timedOut, unrunnable } = splitPrecheckResults(results); // #5332: rc 124 is host load, never a failing check; #6693: rc 4/5 and no-collect output are env.unrunnable
        if (unrunnable.length) {
          for (const x of unrunnable) unrunnableCmds.add(x.command);
          ev({ event: "PRECHECK_UNRUNNABLE", code: ENV_UNRUNNABLE, phase: "run", round, commands: unrunnable.map((x) => ({ command: x.command, rc: x.rc })) });
          T.anomalies.push(`${ENV_UNRUNNABLE}: check(s) could not run in this environment (exit ${unrunnable.map((x) => x.rc).join("/")}, not a code failure); left to CI: ${unrunnable.map((x) => `\`${x.command}\``).join(", ")}`);
        }
        failed = await ciBaseRed(failed, round); // #6565
        const roundFailed = failed.length > 0 || timedOut.length > 0;
        ev({ event: "PRECHECK_COMMANDS", round, results: [...results.map(({ command, rc, ms }) => ({ command, rc, ms })), ...deferred.map((command) => ({ command, status: "deferred-to-ci" }))],
          ms: round$.ms, parallelism, workers, ...(picked.source !== "learned" ? { source: picked.source } : {}), ...(roundFailed ? { self_check: timedOut.length ? "timed_out" : await selfCheckNow() } : {}) });
        verifyFacts.commands = results.map(({ command, rc }) => ({ command, rc }));
        const timedNames = timedOut.length ? timedOutDetail(timedOut, picked.perCommandMs) : "";
        if (timedOut.length) T.anomalies.push(`deferred-to-ci: pre-PR check timed out (host load, not a code failure); left to CI: ${timedNames}`);
        if (!failed.length && timedOut.length && (vcfg.precheckBlock || guardFailing(timedOut))) return await needsHuman(`Environment error (not a check failure): pre-PR check command(s) timed out even after one longer retry, which is host load rather than a failing check; no builder resume was spent, the branch is pushed and nothing merged: ${timedNames}`, ENV_VALIDATE_TIMEOUT);
        if (!failed.length && ciDerived.size) { try { ciAttest.head = String(await git(["rev-parse", "HEAD"])).trim(); } catch { ciAttest.head = null; } } // #6109
        if (!failed.length) { checkCommandsFailing = false; if (round) T.decisions.push(`Declared check commands pass after ${round} builder fix round(s)`); await gatePassed("precheck"); break; }
        const names = failed.map((f) => `\`${f.command}\` (exit ${f.rc})`).join(", ");
        // #5749/#6107: the park names each failing check and carries the last ~40 lines of its output, secrets redacted (run log too)
        const failTail = (fs) => { const rows = fs.map((f) => ({ name: ciDerived.get(f.command)?.name ?? null, command: f.command, rc: f.rc, tail: checkFailureTail(f, { name: ciDerived.get(f.command)?.name }) })); ev({ event: "PRECHECK_FAILED", round, checks: rows.map(({ name, command, rc, tail }) => ({ name, command, rc, tail })) }); return rows.map((r) => r.tail).join(""); };
        if (await materializeFor(failed.map((f) => f.command), failed.map((f) => f.output ?? "").join("\n"))) { round--; continue; } // #6694: the failure read a left-out file: fetched, rerun with no round spent
        if (sparse) { // #6642: a missing-file failure whose path the command never names: fetch it from the output; if a tracked file is still missing it is the worktree, not the change (never ci.red)
          const got = (await Promise.all(failed.map((f) => restoreMissingTracked(io.git, { wt, output: f.output ?? "" })))).flat();
          if (got.length) { ev({ event: "SPARSE_MATERIALIZED", paths: got.slice(0, 20), from: "failure_output" }); T.decisions.push(`Sparse worktree: ${got.length} left-out tracked file(s) named in a failure were fetched: ${got.slice(0, 5).join(", ")}`); round--; continue; }
          const gone = []; for (const f of failed) { if (await missingTrackedFile({ output: String(f.output ?? ""), git: (a) => git(a), sha: "HEAD" })) gone.push(f); }
          if (gone.length) {
            for (const x of gone) unrunnableCmds.add(x.command);
            ev({ event: "PRECHECK_UNRUNNABLE", code: ENV_UNRUNNABLE, phase: "missing_tracked", round, commands: gone.map((x) => ({ command: x.command, rc: x.rc })) });
            T.anomalies.push(`${ENV_UNRUNNABLE}: check(s) read a tracked file missing from the sparse lane worktree (infra, not a code failure); left to CI: ${gone.map((x) => `\`${x.command}\``).join(", ")}`);
            picked = pickChecks(); round--; continue;
          }
        }
        { // #6153: a failing check on a branch behind its base is rerun once on the merged tree before it is classified (the base may have fixed the guard script)
          const sy = await syncBaseForChecks(`after a failing check, before classifying it (the base may have fixed the check's script)`); if (sy.ended) return sy.ended;
          if (sy.merged) { picked = pickChecks(); round--; continue; }
        }
        if (isSplit) return await needsHuman(`Declared check command(s) fail on the refactor:split move (no builder edits a split); nothing merged: ${names}${failTail(failed)}`, OUTCOME_CODES.CI_RED);
        { // #6106: every failed check died on a missing tool/binary (not on its own assertion): prepare dependencies once and rerun, then it is env.tool_missing
          const gap = toolGapFailures(failed);
          if (gap.length && gap.length === failed.length) {
            { // #6138: the probe passed but the run still lacks a module (isolated interpreter ignores user site): install it system-wide once, rerun, then it is env
              const mods = missingPythonModules(gap.map((f) => f.output).join("\n")).filter((m) => !pyModTried.has(m));
              if (mods.length && io.runCommand) {
                const root = process.getuid?.() === 0;
                for (const m of mods) { pyModTried.add(m); for (const command of genericInstallCommands({ kind: "python-module", tool: m }, { root })) await io.runCommand({ command, cwd: wt, timeoutMs: 600000, env: laneEnv() }).catch(() => null); }
                ev({ event: "PRECHECK_PYTHON_MODULE_INSTALL", modules: mods });
                round--; continue;
              }
            }
            if (await reprovisionDeps("check failed on a missing tool")) { round--; continue; }
            ev({ event: "PRECHECK_TOOL_MISSING", commands: gap.map((f) => f.command) });
            return await needsHuman(`Environment error (not a check failure): declared check command(s) could not run because a tool or binary is missing, even after the dependencies were prepared; nothing merged: ${names}${failTail(gap)}`, OUTCOME_CODES.ENV_TOOL_MISSING);
          }
        }
        { // #6094: a failure in a test the diff does not touch gets one rerun before it can be ci.red or spend a builder round
          const dirty = await changedFiles();
          const todo = failed.filter((f) => !flakeReran.has(f.command) && failureOutsideDiff(f.output, dirty));
          if (todo.length && todo.length === failed.length) {
            for (const f of todo) flakeReran.add(f.command);
            const reruns = await heavyStep("precheck", async () => { const out = []; for (const f of todo) { try { out.push(await io.runCommand({ command: f.command, cwd: wt, timeoutMs: vcfg.precheckTimeoutSeconds * 1000, env: laneEnv() })); } catch { out.push({ rc: 1 }); } } return out; });
            ev({ event: "PRECHECK_FLAKE_RERUN", round, commands: todo.map((f) => f.command), results: reruns.map((r) => r?.rc ?? null) });
            if (reruns.every((r) => r?.rc === 0)) { T.decisions.push(`Declared check(s) ${todo.map((f) => `\`${f.command}\``).join(", ")} failed in test file(s) the diff does not touch and passed on one rerun (flake); no fix round spent`); checkCommandsFailing = false; await gatePassed("precheck"); break; }
          }
        }
        checkCommandsFailing = true;
        { const pre = []; const red = await guardRed(failed, { bypass: vcfg.guardBypass === true, all: true, onPreexisting: (p) => pre.push(...p) }); if (red === "bypass") { checkCommandsFailing = false; break; } if (red) return red;
          if (pre.length) { // #6694: pre-existing red (fails on the base too, not a guard): dropped from this lane's failures, no builder round, no deferral
            T.decisions.push(`Declared check(s) ${pre.map((f) => `\`${f.command}\``).join(", ")} also fail on ${base} and are not in the guard set: pre-existing, not this lane's; no fix round spent`);
            ev({ event: "PRECHECK_BASE_PREEXISTING", round, commands: pre.map((f) => f.command) });
            failed = failed.filter((f) => !pre.includes(f));
            if (!failed.length) { checkCommandsFailing = false; break; }
          }
        } // #5239: a guard that also fails on the base defers the lane; #5992: unless the lane is clear of the guarded surface
        { // #6693: identical failing output to the previous round: another builder round (and tier escalation) cannot change it
          const sigs = new Map(failed.map((f) => [f.command, checkFailureSignature(f.output)]));
          const same = precheckSigs && failed.every((f) => precheckSigs.get(f.command) === sigs.get(f.command));
          precheckSigs = sigs;
          if (same) {
            ev({ event: "PRECHECK_REPEAT", round, commands: failed.map((f) => f.command) });
            if (vcfg.precheckBlock || guardFailing(failed)) return await needsHuman(`Declared check command(s) fail with output identical to the previous builder round (verify.precheck_block); no further builder round spent; nothing merged: ${names}${failTail(failed)}`, OUTCOME_CODES.CI_RED);
            T.anomalies.push(`Declared check command(s) still fail with output identical to the previous round; no further builder round: ${names}`);
            break;
          }
        }
        if (round >= vcfg.maxRounds || !sessionId) { if (vcfg.precheckBlock || guardFailing(failed)) return await needsHuman(`Declared check command(s) still failing before the PR (verify.precheck_block); nothing merged: ${names}${failTail(failed)}`, OUTCOME_CODES.CI_RED); T.anomalies.push(`Declared check command(s) still failing before the PR: ${names}`); break; }
        T.decisions.push(`Declared check command(s) failed: ${names}; builder resumed (round ${round + 1}/${vcfg.maxRounds})`);
        const before = String(await git(["rev-parse", "HEAD"])).trim();
        const capped = capLogsEv(failed.map((f) => ({ ...f, log: f.output }))).map((f) => ({ command: f.command, rc: f.rc, output: f.log }));
        // #4390: the builder sees each failure quiet (tail, failing ids, full-log path); the pitfall text stays the capped tail
        const quiet = await Promise.all(failed.map(async (f, i) => {
          const rel = `${CHECK_LOG_DIR}/precheck-${round + 1}-${i + 1}.log`;
          let logPath = null;
          if (io.fs.write) { try { await io.fs.write(`${wt}/${rel}`, String(f.output ?? "")); logPath = rel; } catch { /* tail only */ } }
          const ci = ciDerived.get(f.command); // #5820: name the CI job and its steps, not only the ci-local invocation
          return { command: ci ? `${f.command}  # CI job "${ci.name}" (${ci.why}): ${ci.steps.join(" && ").slice(0, 400)}` : f.command, rc: f.rc, output: quietFailure(f.output, { maxChars: capped[i].output.length || 500, logPath }) };
        }));
        await fixRound("precheck", precheckFailurePrompt(quiet, vcfg.mode), [], "precheck", capped.map((f) => `${f.command}\n${f.output ?? ""}`).join("\n"));
        await upsertStage("implementation");
        result = (await readResult()) ?? result;
        if (String(await git(["rev-parse", "HEAD"])).trim() === before) { if (vcfg.precheckBlock || guardFailing(failed)) return await needsHuman(`Declared check command(s) failing and the builder made no new commit for them (verify.precheck_block); nothing merged: ${names}${failTail(failed)}`, OUTCOME_CODES.CI_RED); T.anomalies.push(`Declared check command(s) failing and the builder made no new commit for them: ${names}`); break; }
        files = await changedFiles();
      }
    }

    // ---- 3b. structure delta (forge#4159): deterministic, before the conformance review; no reviewer run of its own ----
    // A package.json edge between workspace packages the contract does not name blocks (one builder resume) in either
    // conformance mode; import-pair growth and boundary-config loosening only add one line to the reviewer prompt.
    const structureOf = async () => {
      if (!io.structureDelta) return null;
      const d = await io.structureDelta({ cwd: wt, base }).catch(() => null);
      return d && typeof d === "object" && Array.isArray(d.package_edges_added) ? d : null; // `{}`: no workspace packages
    };
    let structure = await structureOf(); // #4502: a light lane gets the same structure gate
    if (structure && !thinGated) {
      const pairs = structure.import_pairs ?? [], sum = (k) => pairs.reduce((n, p) => n + (Number(p?.[k]) || 0), 0);
      const rec = { event: "STRUCTURE_DELTA", edges_added: structure.package_edges_added.length, edges_removed: (structure.package_edges_removed ?? []).length,
        import_files_added: sum("files_added"), import_files_removed: sum("files_removed"), boundary_changed: Boolean(structure.boundary_config_changed?.changed), boundary_loosened: Boolean(structure.boundary_config_changed?.loosens) };
      ev(rec); // run log only: the telemetry write is the merge-time record (forge#4165)
      const undeclared = () => unnamedEdges(applyAmendments(frozen, result?.amendments, issueText).contract, structure);
      let edges = undeclared();
      if (edges.length && sessionId) {
        T.decisions.push(`Undeclared package edge(s) ${edges.map((e) => `${e.from}→${e.to}`).join(", ")}; builder resumed once`);
        await fixRound("structure", structurePrompt(edges, vcfg.mode), [], "structure", edges.map((e) => `undeclared package edge \`${e.from}\` -> \`${e.to}\` (${e.manifest})`).join("\n"));
        await upsertStage("implementation");
        result = (await readResult()) ?? result;
        structure = (await structureOf()) ?? structure;
        edges = undeclared();
      }
      verifyFacts.structure = structure; verifyFacts.undeclaredEdges = edges;
      if (!edges.length) await gatePassed("structure");
      if (edges.length) {
        return await needsHuman(`The change adds dependencies between workspace packages that the frozen contract does not name${sessionId ? ", after one builder resume" : ""}; nothing merged:\n${edges.slice(0, 15).map((e) => `- ${e.from} → ${e.to} (${e.kind}, \`${e.manifest}\`)`).join("\n")}\n\nAdd each to the contract with a reason, or remove it.`, OUTCOME_CODES.STRUCTURE_UNDECLARED_EDGE);
      }
    }
    // ---- 3d. enumerating tests (#4322): new symbols that tests listing their siblings do not name; one resume, then an
    // anomaly (CI stays the gate). Sequence numbers the base already uses: renumbered at hand-off, still colliding = base.conflict.
    if (io.enumeratingMissing && !isSplit && !thinGated) {
      const nmCache = (await io.nonMembers?.load?.(repo).catch(() => null)) ?? [], nmAudit = {}, nmSeen = []; // #6656: learned exclusions; recorded as annotations, no repo commit
      const missingNow = async () => { const raw = (await io.enumeratingMissing({ cwd: wt, base, excluded: nmCache, audit: nmAudit }).catch(() => null)) ?? []; nmSeen.push(...raw); return unjustified(raw, result?.not_members); };
      let missing = await missingNow();
      if (missing.length && vcfg.enumeratingMechanical !== false) { // #5348: the detector names the list entry: write it, then re-check; a session only for the rest (#5480: forge.yaml lean.enumerating.mechanical false skips it)
        const m = await enumeratingMech(missing);
        if (await mechCommit("enumerating", m.applied, m.applied.map((x) => x.test))) missing = await missingNow();
      }
      if (missing.length && await apiEditFix("enumerating_fix", missingEntriesPrompt(missing, vcfg.mode), missing.map((m) => m.test))) missing = await missingNow(); // #5821
      if (missing.length && sessionId) {
        ev({ event: "ENUMERATING_MISSING", count: missing.length });
        T.decisions.push(`Enumerating test(s) miss new symbol(s): ${missing.slice(0, 5).map((m) => `${m.symbol} → ${m.test}`).join(", ")}; builder resumed once`);
        // #5348: one narrow session per stage: pending duplicate-export and English-copy findings ride along (their gates re-check)
        const pend = [];
        if (io.duplicateExports && vcfg.duplicateExports !== false) { let d = await dupsResidual(); if (d.length && await apiEditFix("duplicate_fix", duplicateExportsPrompt(d, vcfg.mode), d.flatMap((x) => [x.path, ...(x.others ?? [])]))) d = await dupsResidual(); if (d.length) pend.push({ title: "Duplicate exports", text: duplicateExportsPrompt(d, vcfg.mode), files: d.flatMap((x) => [x.path, ...(x.others ?? [])]) }); }
        if (io.englishCopies) { const c = (await io.englishCopies({ cwd: wt, base }).catch(() => null)) ?? []; if (c.length) pend.push({ title: "English copies", text: i18nCopiesPrompt(c, vcfg.mode), files: c.map((x) => x.path) }); }
        const task = pend.length ? mergeNarrowTasks([{ title: "Enumerating tests", text: missingEntriesPrompt(missing, vcfg.mode) }, ...pend]) : missingEntriesPrompt(missing, vcfg.mode);
        if (pend.length) T.decisions.push(`Batched narrow fix: enumerating tests with ${pend.map((x) => x.title.toLowerCase()).join(", ")} in one session`);
        await fixRound("enumerating", String(task), [], "enumerating", missing.map((m) => `enumerating test ${m.test} misses new member \`${m.symbol}\``).join("\n") + pend.map((x) => `\n${x.text}`).join(""), { files: [...new Set([...missing.map((m) => m.test), ...pend.flatMap((x) => x.files)])] });
        await upsertStage("implementation");
        result = (await readResult()) ?? result;
        missing = await missingNow();
      }
      await settleNonMembers({ repo, issue, run: runId, seen: nmSeen, notMembers: result?.not_members, audit: nmAudit, post, ev, cache: nmCache, save: io.nonMembers?.save });
      if (!missing.length) await gatePassed("enumerating");
      if (missing.length) T.decisions.push(`Enumerating detector still flags ${missing.slice(0, 5).map((m) => m.symbol).join(", ")} after the mechanical pass; recorded in the run log, no repo commit`); // #6566
      if (missing.length) T.anomalies.push(`Enumerating test(s) still miss new symbol(s): ${missing.slice(0, 5).map((m) => `${m.symbol} → ${m.test}`).join(", ")}`);
    }
    /**
     * #4322: null (nothing to do), {done} (terminal), or {renumbered: true, deterministic?}. Fetches the lane, so the check
     * sees its tip. #4386: the engine renumbers first (no builder, no session); the builder only when that is unsupported.
     * `laneRef`: the pre-merge lane head after a base-sync took the base side of sequence-only conflicts.
     */
    /** #5235: a renumber (hand-off or base-sync) reruns the frozen validates (one fix round on failure, then an anomaly) before the merge. */
    async function revalidateRenumbered(trigger) {
      if (!io.runCommand || !frozen?.validate?.length) return;
      await materializeFor(frozen.validate.map((v) => String(v.command))); // #6642
      const env = laneEnv();
      const runAll = () => revalidate({ validates: frozen.validate, runOne: async (v) => { const x = (await heavyStep("precheck", async () => (await runWithTimeoutRetry((timeoutMs) => io.runCommand({ command: resolveForgedockPaths(String(v.command), { exists: existsSync, checksCli: CHECKS_CLI, forgedockCli: FORGEDOCK_CLI }), cwd: wt, timeoutMs, env }), vcfg.precheckTimeoutSeconds * 1000)).r)) ?? {}; return { rc: x.rc, output: x.output }; } });
      let bad = await runAll();
      ev({ event: "SEQUENCE_REVALIDATED", trigger, failed: bad.map((x) => x.id) });
      if (bad.length && sessionId) {
        const log = bad.map((x) => `${x.id} (exit ${x.rc}): ${x.output.slice(-1500)}`).join("\n");
        const renumberTask = () => `The sequence renumber after ${trigger} changed the tree and these frozen validate commands now fail:\n${log}\n\nFix the cause (the renumber itself is correct), ${syncChecks(vcfg.mode)}, commit. Do not push.`; // called below so the #4362 trigger-literal check parses the call
        await fixRound("sequence", renumberTask(), [], "sequence", log);
        files = await changedFiles();
        bad = await runAll();
      }
      if (bad.length) T.anomalies.push(`Frozen validate(s) fail after the ${trigger} renumber: ${bad.map((x) => x.id).join(", ")}`);
    }
    async function sequenceHandoff(trigger, { laneRef = null } = {}) {
      if (!io.sequenceCheck || isSplit) return null;
      try { await git(["fetch", "origin", lane]); } catch { /* offline: use the local ref */ }
      const collisions = (await io.sequenceCheck({ cwd: wt, base, versioned: o.sequenceVersioned }).catch(() => null)) ?? [];
      if (!collisions.length) return null;
      const before = (await io.sequenceSnapshot?.({ cwd: wt, base }).catch(() => null)) ?? [];
      ev({ event: "SEQUENCE_COLLISION", trigger, files: collisions.map((c) => c.lane) });
      const taken = collisions.filter((c) => c.base.length).map((c) => `${c.lane} vs ${c.base.join(", ")}`).join("; ");
      if (io.sequenceRenumber) {
        const renumber = async (ref) => (await io.sequenceRenumber({ cwd: wt, base, ...(ref ? { laneRef: ref } : {}), regenerate: o.sequenceRegenerate ?? null, versioned: o.sequenceVersioned ?? [], reserve: io.sequenceLease?.reserve ? (x) => io.sequenceLease.reserve({ repo, lane, issue, ...x }) : null, openNumbers: io.sequenceOpenNumbers ? (x) => io.sequenceOpenNumbers({ cwd: wt, lane, ...x }) : null }).catch((e) => ({ unsupported: String(e?.message ?? e) }))) ?? { unsupported: "no result" };
        let det = await renumber(laneRef);
        if (det.nonSequence?.length && !laneRef) { // #4732: base-sync first (sequence files take the base side, the builder resolves the rest), then renumber deterministically
          const pre = String(await git(["rev-parse", "HEAD"])).trim(), left = async () => String(await git(["diff", "--name-only", "--diff-filter=U"]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean);
          let synced = true;
          try { await git(["merge", "--no-edit", base]); } catch {
            const rs = await io.sequenceResolve?.({ cwd: wt, files: await left(), partial: true }).catch(() => null);
            if (rs?.remaining?.length) {
              T.decisions.push(`Sequence renumber (${trigger}): base-sync conflicts in ${rs.remaining.join(", ")}; builder resolves, then the engine renumbers`);
              await fixRound("sequence", sequenceSyncPrompt(base, rs.remaining, vcfg.mode), [], "sequence", `base-sync conflict: ${rs.remaining.join(", ")}`);
            } else synced = Boolean(rs?.ok);
            if (!synced || (await left()).length) { try { await git(["merge", "--abort"]); } catch { /* none */ } try { await git(["reset", "-q", "--hard", pre]); } catch { /* best effort */ } synced = false; }
          }
          if (synced) { det = await renumber(pre); if (det.ok) ev({ event: "SEQUENCE_SYNC_FIRST", trigger, files: det.moves?.length ?? 0 }); }
        }
        if (det.ok && det.moves?.length) {
          ev({ event: "SEQUENCE_RENUMBERED", trigger, mode: "deterministic", moves: det.moves });
          T.decisions.push(`Sequence number(s) taken on ${lane} (${trigger}): ${taken}; renumbered deterministically (no builder): ${det.moves.map((m) => `${m.from} → ${m.to}`).join(", ")}`);
          const v = (await io.sequenceVerify?.({ cwd: wt, base, before, moves: det.moves, versioned: o.sequenceVersioned }).catch(() => null)) ?? { ok: false, problems: ["renumber could not be verified"] };
          if (!v.ok) return { done: await needsHuman(`Sequence-numbered files still collide with ${lane} after the deterministic renumber (${trigger}); nothing merged:\n${v.problems.slice(0, 10).map((x) => `- ${x}`).join("\n")}`, OUTCOME_CODES.BASE_CONFLICT) };
          await gatePassed("sequence");
          files = await changedFiles();
          await revalidateRenumbered(trigger);
          return { renumbered: true, deterministic: true };
        }
        const why = det.unsupported ?? "no movable sequence file";
        ev({ event: "SEQUENCE_RENUMBER_FALLBACK", trigger, reason: why });
        T.decisions.push(`Deterministic renumber not possible (${why}); builder renumbers`);
      }
      T.decisions.push(`Sequence number(s) taken on ${lane} (${trigger}): ${taken}; builder renumbers`);
      await fixRound("sequence", sequencePrompt(collisions, lane, vcfg.mode), [], "sequence", collisions.map((c) => `sequence number collision: ${c.lane} already taken by ${(c.base ?? []).join(", ")}`).join("\n"));
      result = (await readResult()) ?? result;
      const v = (await io.sequenceVerify?.({ cwd: wt, base, before, versioned: o.sequenceVersioned }).catch(() => null)) ?? { ok: false, problems: ["renumber could not be verified"] };
      if (!v.ok) return { done: await needsHuman(`Sequence-numbered files still collide with ${lane} after the builder renumbered (${trigger}); nothing merged:\n${v.problems.slice(0, 10).map((x) => `- ${x}`).join("\n")}`, OUTCOME_CODES.BASE_CONFLICT) };
      await gatePassed("sequence");
      files = await changedFiles();
      await revalidateRenumbered(trigger);
      return { renumbered: true };
    }
    if (!thinGated) { const sq = await sequenceHandoff("hand-off"); if (sq?.done) return sq.done; }
    /** #4406: same-app duplicate exports (verify.duplicate_exports): one "rename or reuse" round, then an anomaly. True when a fix round ran. */
    let engineWhy = null; // the reason an amendment gets when the engine demanded the change (a blank builder why is not its fault)
    async function duplicateGate(trigger) {
      if (!io.duplicateExports || isSplit || vcfg.duplicateExports === false) return false;
      const found = async () => (await io.duplicateExports({ cwd: wt, base }).catch(() => null)) ?? [];
      let dups = await dupsResidual(); // #5348: the deterministic rename first
      const mech = dupMech > 0;
      if (dups.length && sessionId) {
        const text = dups.map((d) => `duplicate export \`${d.symbol}\`: ${d.path} and ${(d.others ?? []).join(", ")}`).join("\n");
        ev({ event: "DUPLICATE_EXPORTS", trigger, count: dups.length });
        T.decisions.push(`Duplicate export(s) (${trigger}): ${dups.slice(0, 5).map((d) => `${d.symbol} in ${d.path} vs ${(d.others ?? []).join(", ")}`).join("; ")}; builder resumed once`);
        engineWhy = `engine-demanded rename: duplicate export(s) ${dups.slice(0, 5).map((d) => d.symbol).join(", ")} (${trigger})`;
        await fixRound("duplicate", duplicateExportsPrompt(dups, vcfg.mode), [], "duplicate", text, { files: dups.flatMap((d) => [d.path, ...(d.others ?? [])]) });
        result = (await readResult()) ?? result;
        files = await changedFiles();
        dups = await found();
        if (dups.length) T.anomalies.push(`Duplicate export(s) remain (${trigger}): ${dups.slice(0, 5).map((d) => `${d.symbol} in ${d.path} vs ${(d.others ?? []).join(", ")}`).join("; ")}`);
        else await gatePassed("duplicate");
        return true;
      }
      if (dups.length) T.anomalies.push(`Duplicate export(s) (${trigger}): ${dups.slice(0, 5).map((d) => `${d.symbol} in ${d.path}`).join("; ")}`);
      else if (mech) await gatePassed("duplicate");
      return mech;
    }
    if (!thinGated) await duplicateGate("hand-off");
    /** #6239: 100644 shebang / directly-invoked *.sh files and dropped +x: the engine's `git update-index --chmod=+x` first, then one builder round, then an anomaly. Never blocks. */
    async function execBitGate(trigger) {
      if (!io.execBits || isSplit || vcfg.execBits === false) return;
      const found = async () => (await io.execBits({ cwd: wt, base }).catch(() => null)) ?? [];
      let bad = await found();
      if (!bad.length) return;
      ev({ event: "EXEC_BIT_FINDINGS", trigger, count: bad.length });
      T.decisions.push(`Exec-bit finding(s) (${trigger}): ${bad.slice(0, 5).map((f) => f.path).join(", ")}`);
      const fixed = (await io.execBitsFix?.({ cwd: wt, findings: bad }).catch(() => null)) ?? [];
      if (fixed.length) {
        try { await git(["commit", "--no-verify", "-m", "fix(forge): executable bit set by the engine, no model session (#6239)"]); } catch { /* the detector re-run decides */ }
        files = await changedFiles();
        bad = await found();
      }
      if (bad.length && sessionId) {
        await fixRound("exec_bits", execBitsPrompt(bad, vcfg.mode), [], "exec_bits", bad.map((f) => `${f.path}: ${f.why}`).join("\n"), { files: bad.map((f) => f.path) });
        result = (await readResult()) ?? result;
        files = await changedFiles();
        bad = await found();
      }
      if (bad.length) T.anomalies.push(`Exec-bit problem(s) remain (${trigger}): ${bad.slice(0, 5).map((f) => `${f.path} (${f.why})`).join("; ")}`);
    }
    if (!thinGated) await execBitGate("hand-off");
    /** #6496: string literals outside a CHECK-constrained column's allowed set in changed files: one builder round, then an anomaly. Never blocks. */
    async function enumLiteralGate(trigger) {
      if (isSplit || vcfg.enumLiterals === false) return;
      const found = async () => (await (io.enumLiterals ?? enumLiteralFindings)({ cwd: wt, base })) ?? [];
      let bad = await Promise.resolve(found()).catch(() => []);
      if (!bad.length) return;
      ev({ event: "ENUM_LITERAL_FINDINGS", trigger, count: bad.length });
      T.decisions.push(`Enum literal finding(s) (${trigger}): ${bad.slice(0, 5).map((f) => `${f.path}:${f.line}`).join(", ")}`);
      if (sessionId) {
        await fixRound("enum_literals", enumLiteralsPrompt(bad, vcfg.mode), [], "enum_literals", bad.map((f) => describeViolation(f)).join("\n"), { files: [...new Set(bad.map((f) => f.path))] });
        result = (await readResult()) ?? result;
        files = await changedFiles();
        bad = await Promise.resolve(found()).catch(() => []);
      }
      if (bad.length) T.anomalies.push(`Enum literal problem(s) remain (${trigger}): ${bad.slice(0, 5).map((f) => describeViolation(f)).join("; ")}`);
    }
    if (!thinGated) await enumLiteralGate("hand-off");
    /** #4591: lane-added migrations the repo's generator did not produce: one builder round (stage "sequence"), then an anomaly. */
    async function migrationGate(trigger) {
      if (!io.migrationGenerator || isSplit) return;
      const found = async () => (await io.migrationGenerator({ cwd: wt, base }).catch(() => null)) ?? [];
      let bad = await found();
      if (!bad.length) return;
      ev({ event: "MIGRATION_HAND_NAMED", trigger, count: bad.length });
      if (sessionId) {
        T.decisions.push(`Hand-named migration(s) (${trigger}): ${bad.slice(0, 5).join("; ")}; builder resumed once`);
        await fixRound("sequence", migrationGeneratorPrompt(bad, vcfg.mode), [], "sequence", bad.join("\n"));
        result = (await readResult()) ?? result;
        files = await changedFiles();
        bad = await found();
      }
      if (bad.length) T.anomalies.push(`Hand-named migration(s) remain (${trigger}): ${bad.slice(0, 5).join("; ")}`);
      else await gatePassed("sequence");
    }
    if (!thinGated) await migrationGate("hand-off");
    /** #4596: keys added to a non-en locale catalog as English copies: one translate round, then an anomaly. True when a fix round ran. */
    async function i18nGate(trigger) {
      if (!io.englishCopies || isSplit) return false;
      const found = async () => (await io.englishCopies({ cwd: wt, base }).catch(() => null)) ?? [];
      let cp = await found();
      const brief = () => cp.slice(0, 5).map((d) => `${d.path}:${d.key}`).join("; ");
      if (cp.length && sessionId) {
        ev({ event: "I18N_ENGLISH_COPIES", trigger, count: cp.length });
        T.decisions.push(`English copies in locale catalogs (${trigger}): ${brief()}; builder resumed once`);
        await fixRound("duplicate", i18nCopiesPrompt(cp, vcfg.mode), [], "duplicate", cp.map((d) => `english copy \`${d.key}\` in ${d.path}`).join("\n"));
        result = (await readResult()) ?? result;
        files = await changedFiles();
        const before = cp;
        cp = await found();
        if (cp.length) T.anomalies.push(`English copies remain in locale catalogs (${trigger}): ${brief()}`);
        else await gatePassed("i18n");
        return before.length > 0;
      }
      if (cp.length) T.anomalies.push(`English copies in locale catalogs (${trigger}): ${brief()}`);
      return false;
    }
    if (!thinGated) await i18nGate("hand-off");
    /** #4406: verify.post_merge (else the scoped typecheck) on the merged tree before the base-sync push; fix rounds up to verify.max_rounds. */
    async function postMergeGate(trigger) {
      let commands = io.runCommand && !isSplit ? [...new Set([...postMergeCommands({ configured: vcfg.postMerge, scoped: (await io.postMergeChecks?.({ cwd: wt, base }).catch(() => [])) ?? [], mode: vcfg.mode }), ...(guardOn() ? vcfg.invariants : [])])] : [];
      if (stackInvalidation) { const all = commands; commands = invalidatedChecks({ changedPaths: stackInvalidation.changedPaths, checks: commands }); if (commands.length < all.length) T.decisions.push(`Stacked lane: ${all.length - commands.length} check(s) not re-run, the dependency's final diff does not touch them`); } // #5833 // #5239: the guard set also runs on the merged tree
      let fixed = false, results = [];
      if (commands.length) await materializeFor(commands); // #6642
      for (let round = 0; commands.length; round++) {
        await renew();
        results = [];
        for (const command of commands) {
          let x; try { x = await heavyStep("precheck", async () => (await runWithTimeoutRetry((timeoutMs) => io.runCommand({ command, cwd: wt, timeoutMs, env: laneEnv() }), vcfg.precheckTimeoutSeconds * 1000)).r); } catch (e) { x = { rc: 127, output: String(e?.message ?? e) }; }
          results.push({ command, rc: Number(x?.rc ?? 1), output: String(x?.output ?? "") });
        }
        ev({ event: "POST_MERGE_CHECKS", trigger, round, results: results.map(({ command, rc }) => ({ command, rc })) });
        const failed = results.filter((r) => r.rc !== 0), names = failed.map((f) => `\`${f.command}\` (exit ${f.rc})`).join(", ");
        if (!failed.length) { if (round) await gatePassed("post_merge"); break; }
        if (round >= vcfg.maxRounds || !sessionId) { T.anomalies.push(`Post-merge check(s) still fail after merging ${base} (${trigger}): ${names}`); break; }
        T.decisions.push(`Post-merge check(s) failed after merging ${base} (${trigger}): ${names}; builder resumed before the push (round ${round + 1}/${vcfg.maxRounds})`);
        const before = String(await git(["rev-parse", "HEAD"])).trim();
        const capped = capLogsEv(failed.map((f) => ({ ...f, log: f.output }))).map((f) => ({ command: f.command, rc: f.rc, output: f.log }));
        await fixRound("post_merge", postMergeFailurePrompt(capped, vcfg.mode), [], "post_merge", capped.map((f) => `${f.command}\n${f.output ?? ""}`).join("\n"));
        result = (await readResult()) ?? result;
        fixed = true;
        if ((String(await git(["rev-parse", "HEAD"])).trim()) === before) { T.anomalies.push(`Post-merge check(s) failing and the builder made no new commit for them: ${names}`); break; }
      }
      return { fixed, stuck: results.filter((r) => r.rc !== 0 && guardFailing([r])), ran: results.map(({ command, rc }) => `${command}: ${rc === 0 ? "pass" : `fail (exit ${rc})`}`).join("; ") };
    }
    /** #6565: a failed CI-derived row is run once on the merge base (its plan minus the repo pin); red there too (no env signature), it is the base's, recorded and spent no fix round. */
    async function ciBaseRed(failed, round) {
      const ci = failed.filter((f) => ciDerived.has(f.command));
      if (!ci.length || !io.runCommand || !io.fs?.read || !io.fs?.write) return failed;
      const baseCmd = new Map();
      for (const f of ci) {
        const m = /(\.forge-lean\/ci-precheck\/)([^\s'"]+\.json)/.exec(f.command);
        if (!m) continue;
        try {
          const plan = JSON.parse(await io.fs.read(`${wt}/${m[1]}${m[2]}`)); delete plan.repo;
          await io.fs.write(`${wt}/${m[1]}base-${m[2]}`, `${JSON.stringify(plan)}\n`);
          baseCmd.set(f.command, f.command.replace(m[0], `${wt}/${m[1]}base-${m[2]}`));
        } catch { /* no base command: the failure stays the lane's */ }
      }
      if (!baseCmd.size) return failed;
      const runs = await heavyStep("precheck", () => runOnBase({ commands: [...baseCmd.values()], git, runCommand: io.runCommand, mergeBase: base, cwd: wt, env: laneEnv(), timeoutMs: vcfg.precheckTimeoutSeconds * 1000 }));
      const baseRuns = ci.filter((f) => baseCmd.has(f.command)).map((f) => ({ ...runs.find((b) => b.command === baseCmd.get(f.command)), command: f.command }));
      const { baseRed } = classifyBaseRed({ failed: ci, baseRuns });
      if (!baseRed.length) return failed;
      ev({ event: "CI_PRECHECK_BASE_RED", round, jobs: baseRed.map((f) => ciDerived.get(f.command).job) });
      T.decisions.push(`CI_PRECHECK_BASE_RED: CI job(s) ${baseRed.map((f) => `"${ciDerived.get(f.command).name}"`).join(", ")} fail identically on ${base}; recorded as the base's, no builder fix round spent`);
      return failed.filter((f) => !baseRed.includes(f));
    }
    /** #5239: verify.invariants are the pre-merge guard set; blocking unless verify.guard_block is false. */
    function guardOn() { return vcfg.guardBlock !== false && (vcfg.invariants ?? []).length > 0; }
    function guardFailing(failed) { return guardOn() && failed.some((f) => vcfg.invariants.includes(f.command)); }
    /** #5239: guard commands failing here are run once on the base; failing there too, the lane is deferred (base.red) and the introducing issue is told. null: the failure is the lane's. */
    async function guardRed(failed, { bypass = false, all = false, onPreexisting = null } = {}) { // #6694: all = probe every failed check on the base, not only the guard set (precheck rounds)
      const g = all ? failed.filter((f) => guardOn() || !(vcfg.invariants ?? []).includes(f.command)) : failed.filter((f) => guardFailing([f]));
      if (!g.length || isSplit || !io.runCommand) return null;
      const baseRuns = await heavyStep("precheck", () => runOnBase({ commands: g.map((f) => f.command), git, runCommand: io.runCommand, mergeBase: base, cwd: wt, env: laneEnv(), timeoutMs: vcfg.precheckTimeoutSeconds * 1000 }));
      const { baseRed: red, env: envRed } = classifyBaseRed({ failed: g, baseRuns });
      const tailOf = (c) => String(baseRuns.find((b) => b.command === c)?.output ?? "").slice(-4096);
      if (envRed.length) {
        T.decisions.push(`env.base_probe: guard command(s) ${envRed.map((f) => `\`${f.command}\``).join(", ")} failed on ${base} with an environment signature, not a red base; the failure stays the lane's. Base output tail: ${envRed.map((f) => tailOf(f.command).slice(-500)).join(" | ")}`);
        ev({ event: "BASE_PROBE_ENV", code: "env.base_probe", commands: envRed.map((f) => f.command), output: envRed.map((f) => tailOf(f.command).slice(-500)) });
      }
      let baseRed = red;
      if (baseRed.length && typeof io.verifyBaseOnHost === "function") { // R6: a pass on the bare base tip at the host makes the sandbox result environment
        const ok = [];
        for (const f of baseRed) { let r = null; try { r = await io.verifyBaseOnHost({ command: f.command, base }); } catch { /* no verdict */ } if (Number(r?.rc) === 0) ok.push(f); }
        if (ok.length) { T.decisions.push(`env.base_probe: guard command(s) ${ok.map((f) => `\`${f.command}\``).join(", ")} pass on the bare ${base} tip at the host; the sandbox base failure is environment, no issue filed`); baseRed = baseRed.filter((f) => !ok.includes(f)); }
      }
      if (!baseRed.length) return null;
      if (all && !vcfg.precheckBlock) { // a non-guard check that is red on the base too is pre-existing: not the lane's to fix, and (checks non-blocking) no reason to defer it; the guard set, or verify.precheck_block, still defers (#5239, #6694 R1)
        const pre = baseRed.filter((f) => !guardFailing([f]));
        if (pre.length) { onPreexisting?.(pre); baseRed = baseRed.filter((f) => !pre.includes(f)); if (!baseRed.length) return null; }
      }
      // #5913: a lane whose own diff touches the failing guard's files may be the base fix; deferring it behind the red it repairs is circular. Skip the deferral only when the guard re-run on the lane tree passes.
      const changedNow = String(await git(["diff", "--name-only", `${base}...HEAD`]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean);
      if (diffTouchesGuard({ changed: changedNow, failed: baseRed })) {
        const reruns = await heavyStep("precheck", async () => { const out = []; for (const f of baseRed) { try { out.push(await io.runCommand({ command: f.command, cwd: wt, timeoutMs: vcfg.precheckTimeoutSeconds * 1000, env: laneEnv() })); } catch { out.push({ rc: 1 }); } } return out; });
        if (reruns.every((r) => r?.rc === 0)) { T.decisions.push(`Guard command(s) ${baseRed.map((f) => `\`${f.command}\``).join(", ")} fail on ${base} but pass on this lane's tree (the lane changes the files the failure names); not deferred (base.red)`); return null; }
      }
      const att = await attributeBaseRed({ failed: baseRed, git, base });
      if (bypass && baseRed.length === failed.length) { // R2: bypass only when every failed command is base-red; non-guard or lane-broken failures stay the lane's. #5992: a lane clear of the guarded surface goes on; the guard is re-run on the merged tree at merge (the base-sync post-merge gate)
        let laneFiles = [];
        try { laneFiles = String(await git(["diff", "--name-only", `${base}...HEAD`])).split("\n"); } catch { /* no diff: no bypass */ }
        if (bypassesGuard({ laneFiles, att })) {
          T.decisions.push(`Guard command(s) ${baseRed.map((f) => `\`${f.command}\``).join(", ")} are red on ${base} (last change ${att.sha.slice(0, 12)}${att.issue ? `, #${att.issue}` : ""}) but this lane touches none of the files they name; proceeding, the guard is re-run at merge`);
          ev({ event: "BASE_RED_BYPASS", commands: baseRed.map((f) => f.command), sha: att.sha, issue: att.issue ?? null });
          return "bypass";
        }
      }
      let baseSha = "", commitDate = "";
      try { baseSha = String(await git(["rev-parse", base])).trim(); } catch { /* key falls back to the attributed sha */ }
      try { if (att?.sha) commitDate = String(await git(["show", "-s", "--format=%cI", att.sha])).trim(); } catch { /* no reopen */ }
      const cmds = baseRed.map((f) => f.command), outputs = Object.fromEntries(cmds.map((c) => [c, tailOf(c)]));
      const n = await reportBaseRed({ ghc: ghw, repo, base, att, laneIssue: issue, commands: cmds, outputs, baseSha, commitDate });
      T.decisions.push(`Guard command(s) ${cmds.map((c) => `\`${c}\``).join(", ")} also fail on ${base}${att ? ` (last change ${att.sha.slice(0, 12)}${att.issue ? `, #${att.issue}` : ""})` : ""}; lane deferred behind ${n ? `#${n}` : "the base fix"}; if this lane fixes it, change the guard's files or land it through review-finalize merge-gate --manual-pr --owner-requested`);
      recordBaseVerdict({ repo, base, sha: baseSha, red: true, att, commands: cmds, outputs }); // #5992: later lanes and the dispatcher's probe reuse this verdict
      ev({ event: "BASE_RED", commands: cmds, output: cmds.map((c) => tailOf(c).slice(-500)), sha: att?.sha ?? null, issue: att?.issue ?? null, tracked: n });
      return await finish("deferred", `base ${base} is red on guard command(s) ${cmds.join(", ")}; deferred behind ${n ? `#${n}` : "the base fix"} (owner escape: review-finalize merge-gate --manual-pr --owner-requested)`, { code: OUTCOME_CODES.BASE_RED, retryInSeconds: 900 }, OUTCOME_CODES.BASE_RED);
    }
    const structureLine = structureNote(structure);

    phaseLedger.enter("ci_wait");
    // ---- 3c. verify by CI (#4167): ci|hybrid push the branch and run the repo's CI on GitHub runners, before review ----
    // A red run resumes the builder with the failed jobs' logs (verify.max_rounds), slow CI ends ci-pending, and CI that
    // cannot run falls back once to local validation. A head verified here lets the precheck accept validate ids left to CI.
    let ciVerifiedHead = null, ciFellBack = false, ciRounds = 0;
    const ciSeenRuns = [];
    const ciReruns = new Map(); // #4586: head -> {rr} of the one rerun of its failed jobs, spent before any fix round
    let ciGateNames; // #4387: checks that gate CI verification, read once per lane
    /** Verifies the current head; returns {done} with a terminal result, or {fixes} (builder CI-fix rounds that moved the head). */
    async function ciVerify(trigger) {
      let fixes = 0;
      for (;;) {
        await untrackToolState({ git, base, ev, keep: await keepPaths(), maxBytes: maxFileBytes(io.env ?? process.env) }); // #4621: gitPush's untrack commit would move HEAD after `head` was read; do it first so head is the pushed tip
        await reconcileLaneBranch(); // #5202: likewise the checkpoint reconcile merge
        await signOffUnpushed(); // #4651: likewise the sign-off rewrite
        const head = String(await git(["rev-parse", "HEAD"])).trim();
        if (head === ciVerifiedHead || ciFellBack) return { fixes };
        files = await changedFiles();
        if (ciGateNames === undefined) ciGateNames = vcfg.workflow ? null : await ciGate({ io, lane, mergeWait, verify: vcfg });
        const verifyArgs = { io, branch, head, changedFiles: files, verify: vcfg, ciMaxMinutes, now, sleep, random, exclude: ciSeenRuns, gate: ciGateNames,
          push: !vcfg.cancelSuperseded || vcfg.cancelSuperseded === "off" ? () => gitPush(["push", "-u", "origin", branch]) : async () => { // #5718: runs of the head this push replaces are cancelled
            const pushedAt = now(); await gitPush(["push", "-u", "origin", branch]);
            const c = await cancelSuperseded({ io, branch, head, mode: vcfg.cancelSuperseded, pushedAt });
            if (c.cancelled.length || c.failed.length) ev({ event: "CI_SUPERSEDED_CANCEL", head, cancelled: c.cancelled, failed: c.failed });
          },
          onSettle: (rec) => ev({ event: "CI_SETTLE", head, ...rec }), // #5718: verify.settle shadow/condition record
          onPoll: async () => { await renew(); onProgress({ event: "phase_paused", phase: "verify", detail: `CI verification pending on ${branch}` }); } };
        let v = await runCiVerify(verifyArgs);
        if (v.runId != null) ciSeenRuns.push(v.runId);
        const rec = { event: "CI_VERIFY", trigger, mode: vcfg.mode, round: ciRounds, result: v.result, skipped: v.result === "skipped", run_url: v.runUrl ?? null, failures: v.failures.map((f) => f.job) };
        ev(rec); await emit({ ...rec, phase: "verify" });
        const row = (res) => { T.verify = [res, `mode ${vcfg.mode}, ${ciRounds} fix round(s)${v.runUrl ? `, ${v.runUrl}` : ""}`]; };
        if (v.result === "pass" || v.result === "skipped") {
          ciVerifiedHead = head;
          if (v.result === "pass") { await gatePassed("ci_red", "merge_ci"); gateRec("ci", ciRounds > 0 ? "block" : "pass", ciRounds > 0 ? true : null); } // #6208
          row(v.result === "pass" ? `CI green at ${head.slice(0, 12)}` : "skipped (docs-only change)");
          if (v.result === "skipped") T.decisions.push(`CI verification skipped: ${v.detail}`);
          return { fixes };
        }
        if (v.result === "timeout") {
          row("CI pending");
          T.anomalies.push("CI verification still pending at the wait budget");
          return { done: await finish("ci-pending", `CI verification of ${branch} still pending after ${ciMaxMinutes} min; rerun resumes the branch`) };
        }
        if (v.result === "unavailable") {
          if (isSplit) return { done: await needsHuman(`CI verification unavailable for the refactor:split move (${v.detail}); a split never falls back to builder validation; nothing merged.`) };
          ciFellBack = true;
          row("unavailable: local fallback");
          T.decisions.push(`CI verification unavailable (${v.detail}); builder runs the validate commands locally`);
          await builder(++attemptN, ciUnavailablePrompt(), sessionId ?? null, false, undefined, { trigger: "ci_unavailable" });
          await upsertStage("implementation");
          result = (await readResult()) ?? result;
          return { fixes: fixes + 1 };
        }
        // fail
        // #4586: `verify.flaky` failures are reported, never block; the rest are rerun once before any round is counted.
        let sp = splitFlaky(v.failures, vcfg.flaky);
        const greenNow = (note) => { ciVerifiedHead = head; row(`CI green at ${head.slice(0, 12)}${note}`); return gatePassed("ci_red", "merge_ci"); };
        const reportFlaky = () => { if (!sp.flaky.length) return; const n = sp.flaky.map((f) => f.job); T.anomalies.push(`Known-flaky CI failure(s) reported, not blocking (verify.flaky): ${n.join(", ")}`); ev({ event: "CI_FLAKY_REPORTED", trigger, head, jobs: n }); };
        reportFlaky();
        if (!sp.own.length) { await greenNow(" (only verify.flaky failures)"); return { fixes }; }
        if (!isSplit && !ciReruns.has(head)) {
          const own = new Set(sp.own.map((f) => f.job)), vOwn = { ...v, failures: sp.own, failedChecks: v.failedChecks?.filter((c) => own.has(c.name)) };
          const rr = await rerunFailedOnce({ io, v: vOwn });
          ciReruns.set(head, { rr });
          const v2 = rr.ok ? await runCiVerify({ ...verifyArgs, rerunOf: rerunTarget(vOwn) }) : null;
          if (rr.detail !== "no rerun seam") ev({ event: "CI_FLAKE_RERUN", trigger, head, runs: rr.runs, jobs: rr.jobs, result: v2?.result ?? "rerun-failed", detail: v2?.detail ?? rr.detail });
          if (v2?.result === "pass") {
            await greenNow(" after a rerun of the failed jobs");
            T.decisions.push(`CI verification red (${sp.own.map((f) => f.job).join(", ")}); green after one rerun of the failed jobs (flake), no fix round spent`);
            return { fixes };
          }
          if (v2?.result === "timeout") return { done: await finish("ci-pending", `CI rerun of the failed jobs on ${branch} still pending after ${ciMaxMinutes} min; rerun resumes the branch`) };
          if (v2?.result === "fail") {
            v = v2; if (v.runId != null) ciSeenRuns.push(v.runId);
            sp = splitFlaky(v.failures, vcfg.flaky); reportFlaky();
            if (!sp.own.length) { await greenNow(" (only verify.flaky failures)"); return { fixes }; }
          }
        }
        const jobs = sp.own.map((f) => f.job).join(", ") || "unknown job";
        row(`CI red (${jobs})`);
        if (ciRounds >= vcfg.maxRounds || !sessionId) {
          return { done: await needsHuman(`CI verification failed on \`${branch}\` at \`${head.slice(0, 12)}\` after ${ciRounds} fix round(s); nothing merged:\n${sp.own.slice(0, 10).map((f) => `- ${f.job}${f.url ? ` (${f.url})` : ""}`).join("\n")}`, OUTCOME_CODES.CI_RED) };
        }
        ciRounds++; fixes++;
        T.decisions.push(`CI verification red (${jobs}); builder resumed with the failed logs (round ${ciRounds}/${vcfg.maxRounds})`);
        ev({ event: "CI_FIX_ROUND", trigger, round: ciRounds, jobs: sp.own.map((f) => f.job) });
        await fixRound("ci", ciFailurePrompt(sp.own, vcfg.mode), [], "ci_red", failureLog(sp.own));
        await upsertStage("implementation");
        result = (await readResult()) ?? result;
        if (String(await git(["rev-parse", "HEAD"])).trim() === head) {
          // #4387/#4586: no commit says the failure is not the change's; the failed jobs were already rerun once on this head (before the round).
          const rr = ciReruns.get(head)?.rr ?? { ok: false, detail: isSplit ? "refactor:split" : "no rerun seam" };
          const how = !rr.ok ? (rr.detail === "no rerun seam" ? "" : ` (rerun of the failed jobs not possible: ${rr.detail})`) : " and stayed red after one rerun of the failed jobs";
          return { done: await needsHuman(`CI verification failed on \`${branch}\` (${jobs}) and the builder made no new commit for it${how}; nothing merged.`, OUTCOME_CODES.CI_RED) };
        }
      }
    }

    phaseLedger.enter("precheck");
    // ---- 4. conformance: typed amendments, deterministic precheck, structured review; the engine computes the verdict ----
    // enforce: every failure class blocks (one builder resume, then needs-human). shadow: the verdict is computed and posted,
    // but only what the previous reviewer enforced blocks (a review that finds a requirement not implemented, or a regression),
    // plus the precheck's equivalent: a failed validate command or a requirement the builder reported as not done (#4160).
    // A review without usable rows ends needs-human (or, with engine.review_incomplete: degraded, merges flagged).
    await label("in-review");
    let shadow = conformance !== "enforce";
    // per-kind modes (engine.conformance_kinds) apply until a risk path forces the whole lane to enforce (#4398)
    const kindsNow = () => (riskEnforced ? null : kinds);
    const recording = () => shadow || (!riskEnforced && Object.keys(kinds).length > 0); // the gate records what it would have blocked
    const blockingOf = (fs, allow) => blockingFailures(fs, { shadow, kinds: kindsNow(), allow });
    const enforcedKinds = () => Object.entries(kinds ?? {}).filter(([, m]) => m === "enforce").map(([c]) => c); // unclog: an explicit enforce re-promotes an advisory code
    let effective = frozen, review = null, lastAmend = "", resumes = 0, lastFailKey = null, lastRound = null, verdict = null, degraded = null, triggerSkipped = false, selfReviewCompared = false;
    const TRIGGER_SKIP = "skipped (review.trigger enforce: no risk trigger)";
    const triggerSkipNote = "## Conformance Review\n**Skipped by `review.trigger: enforce`:** no risk path, package edge or hotspot in the diff, and every deterministic gate passed; no reviewer ran (#4273).";
    let pendingDecisions = [], firstRounds = null, firstReply = null, lastDecided = "";
    let baseTree = null; // #4695: the base file list, read once and only when a decision amendment needs it
    let genPaths = null; // forge#4519: maintenance.generated_paths from hotspots.sh (plan facts; one config-only call without them, never on light lanes)
    const advisorySeen = new Set();
    /** unclog: an advisory row is recorded once per lane as a decision line (trajectory + PR), never as a failure. */
    function noteAdvisory(rows) {
      for (const f of rows ?? []) {
        const line = `Advisory (not blocking): ${f.code}${f.kind ? ` ${f.kind}` : ""}: ${String(f.detail ?? "").slice(0, 300)}`;
        if (advisorySeen.has(line)) continue;
        advisorySeen.add(line); T.decisions.push(line);
      }
      if (rows?.length) ev({ event: "ADVISORY", rows: rows.map((f) => f.kind ?? f.code) });
    }
    async function amend() {
      genPaths ??= (hotFacts ? hotFacts.generated_paths : light ? [] : (await hotspotsOf({ paths: [] }))?.generated_paths) ?? [];
      const wantsDecision = (Array.isArray(result?.amendments) ? result.amendments : []).some((x) => x?.kind === "decision");
      baseTree ??= wantsDecision ? String(await git(["ls-tree", "-r", "-z", "--name-only", base]).catch(() => "")).split("\0").filter(Boolean) : null;
      const addedPaths = wantsDecision ? String(await git(["diff", "--name-only", "--diff-filter=A", `${base}...HEAD`]).catch(() => "")).split("\n").filter(Boolean) : [];
      const own = Array.isArray(result?.amendments) ? result.amendments : [];
      const ownKeys = new Set(own.map((x) => JSON.stringify(x)));
      const dd = dedupeAddRequirements(frozen, [...priorAmendments.filter((x) => !ownKeys.has(JSON.stringify(x))), ...own]); // #5773: a requeue does not renumber a re-added row
      const all = dd.amendments;
      if (dd.dropped.length) T.decisions.push(`add-requirement ${dd.dropped.map((x) => x.id).join(", ")} dropped: its quote is already a contract row or re-added later (#5773)`);
      // #6334: an unrelated-ci-failure claim naming `tests` and the failing `command` is checked against the base: ids that pass there are the branch's own breakage
      const claim = all.find((x) => x?.kind === "unrelated-ci-failure" && Array.isArray(x.tests) && x.tests.length && typeof x.command === "string" && x.command.trim() && !isSplit && io.runCommand);
      let baseFailing = null;
      if (claim) {
        const br = await runOnBase({ commands: [claim.command], git, runCommand: io.runCommand, mergeBase: base, cwd: wt, env: laneEnv(), timeoutMs: vcfg.precheckTimeoutSeconds * 1000 }).catch(() => []);
        baseFailing = baseFailingIds(claim.tests, br[0]);
      }
      const a = applyAmendments(frozen, all, issueText, { generatedPaths: genPaths, baseFiles: baseTree?.length ? baseTree : null, addedPaths, defaultWhy: engineWhy, baseFailing });
      const ad = applyRequirementDecisions(a.contract, trustedComments); // #5773: the operator's decision wins over replayed amendments and reaches amendment-added rows
      if (ad.applied.length) {
        a.contract = deferChecklessPostDeploy(ad.contract).contract;
        const k = ad.applied.join(", ");
        if (k !== lastDecided) { lastDecided = k; T.decisions.push(`FORGE:DECISION applied to the amended contract: ${k} tracked post-deploy`); }
      }
      const sig = JSON.stringify(a.applied);
      if (a.applied.length && sig !== lastAmend) {
        lastAmend = sig;
        try { await post("FORGE:AMENDMENT", renderAmendments(a.applied, {}, { contract: hash, amendments: all })); } // #5020: retried by ghw; a still-failing post is an anomaly, never an engine-error
        catch (e) { T.anomalies.push(`FORGE:AMENDMENT comment not posted: ${String(e?.message ?? e).slice(0, 160)}`); }
        T.decisions.push(`Contract amended: ${a.applied.map((x) => `${x.kind} ${x.target}`).join(", ")}`);
      }
      pendingDecisions = a.decisions; // #4737: persisted only once the PR merges
      effective = a.contract;
      return []; // #6083: an invalid amendment is simply not applied; no amendment syntax or id-reuse gate
    }
    const IGNORE = [`${LEAN_DIR}/`];
    /** Up to two reviewer runs; a reply without usable rows (unparseable, incomplete, inconsistent) is re-asked, never charged to the builder. */
    function reviewOnce() { return phaseLedger.during("review", reviewOnceRaw); }
    /** The reviewer's inputs and full prompt for the current head: no lane state is touched, so it can run before precheck finishes (#5436). */
    async function reviewPrep() {
      const diff = String(await git(["diff", `${base}...HEAD`]));
      const stat = Buffer.byteLength(diff, "utf-8") > REVIEW_DIFF_MAX_BYTES ? String(await git(["diff", "--stat=200", `${base}...HEAD`]).catch(() => "")) : "";
      const listed = new Set(String(await git(["ls-files"]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean));
      // #5339: validate-command paths that fake the real path (mocks, fakes, stubs): they cannot verify an e2e/manual requirement
      const cmdPaths = [...new Set((effective.validate ?? []).flatMap((v) => String(v.command ?? "").split(/\s+/)).map((t) => t.replace(/^["']+|["']+$/g, "")).filter((t) => listed.has(t)))];
      const ctx = { contract: effective, changedFiles: files, issueText, pathExists: (x) => listed.has(x), repoFiles: listed, ignore: IGNORE, e2e: { faked: fakedPaths(cmdPaths, (x) => readFileSync(join(wt, x), "utf8")), checks: vcfg.e2e?.checks ?? [], sandboxes: Object.keys(vcfg.sandboxes ?? {}), isSpec: (x) => e2eSpecs([x], vcfg.e2e).length > 0 } };
      const prompt = reviewerPrompt({ onTruncate: (t) => ev({ event: "REVIEW_DIFF_TRUNCATED", ...t }), reproFlag: reproQ, issue: iss, comments: trustedComments, contract: effective, result, files, diff, stat, base, structure: structureLine, ignore: IGNORE, domains, relaxations, investigationVerdict: investigationVerdict(await io.fs.read(`${wt}/.forge-lean/investigation.md`).catch(() => null)) });
      return { ctx, prompt };
    }
    // #5821: API-eligible only with the whole diff embedded (no file reads needed) and no relaxed risk paths; the prompt carries a truncation note otherwise
    const reviewerCall = (prompt) => callRunner({ role: "reviewer", issue, cwd: wt, model: reviewerModel, resume: null, system: REVIEWER_SYSTEM, readOnly: true, prompt, apiEligible: !relaxations.length && !/\[diff is \d+ bytes, over the \d+-byte budget/.test(prompt) });
    /** #5436: the first reviewer call, started beside guard+precheck by gate(); null when none is pending. */
    let specReview = null;
    /** #6516: reviewed files (the lane ignore list applied) and the coverage of the latest review; shard calls read a slice of a large diff each. */
    const reviewedFilesOf = (fs) => fs.filter((x) => !IGNORE.some((pre) => x.startsWith(pre)));
    let lastCoverage = null;
    async function reviewShardsRun() {
      const list = reviewShards(reviewedFilesOf(files), reviewShardFiles), out = { files: [], regressions: [] };
      for (let i = 0; i < list.length; i++) {
        const diff = String(await git(["diff", `${base}...HEAD`, "--", ...list[i]]).catch(() => ""));
        const stat = Buffer.byteLength(diff, "utf-8") > REVIEW_DIFF_MAX_BYTES ? String(await git(["diff", "--stat=200", `${base}...HEAD`, "--", ...list[i]]).catch(() => "")) : "";
        await renew();
        const rr = await reviewerCall(reviewShardPrompt({ shard: list[i], index: i, total: list.length, diff, stat, base }));
        await attempt("review", ++reviewN, rr, null, "review");
        const parsed = parseReview(rr?.text);
        for (const f of Array.isArray(parsed?.files_reviewed) ? parsed.files_reviewed : []) if (list[i].includes(String(f))) out.files.push(String(f));
        for (const r of Array.isArray(parsed?.regressions) ? parsed.regressions : []) out.regressions.push(r);
      }
      return out;
    }
    async function reviewOnceRaw() {
      const spec = specReview; specReview = null;
      const { ctx, prompt } = await reviewPrep();
      let d = null, first = null, covered = []; // #6516: covered = files the shard calls read
      const big = reviewedFilesOf(files).length >= reviewShardFiles;
      for (let t = 0; t < 3; t++) {
        // #4327/#5164: a third run only when the repaired reply is incomplete solely by reviewer slips (unresolved evidence paths, coverage misquotes).
        if (t === 2) {
          if (d.state !== "review.incomplete" || !reaskable(d.failures.map((f) => f.detail))) break;
          T.decisions.push(`Review incomplete only by row gaps, unresolved evidence paths or coverage misquotes (${(d.missing ?? []).join(", ")}); reviewer re-asked once more`);
        }
        // #4160: a reply with rows missing is re-asked for those ids only; an unparseable one gets the full prompt again.
        const repair = first && (d.state === "review.incomplete" || d.state === "review.inconsistent");
        await renew();
        let rr, got = false;
        if (t === 0 && spec) { try { rr = await spec.adopt(); got = true; T.decisions.push("Review started beside guard+precheck and adopted (#5436)"); } catch { got = false; } }
        if (!got) rr = await reviewerCall(repair ? reviewerRepairPrompt({ missing: d.missing ?? [], problems: d.failures.map((f) => f.detail), rows: first, criteria: (d.missing ?? []).includes("issue_coverage") ? criterionLines(issueText) : [], uncited: big ? reviewCoverage(first, files, IGNORE, covered).uncited : [] }) : prompt);
        await renew();
        await attempt("review", ++reviewN, rr, null, "review");
        const parsed = parseReview(rr?.text);
        review = repair ? mergeReviewRows(first, parsed) : parsed;
        if (review && repair && first) review.files_reviewed = [...new Set([...(first.files_reviewed ?? []), ...(parsed?.files_reviewed ?? [])])];
        if (review && t === 0 && big) { const sh = await reviewShardsRun(); covered = sh.files; review.regressions = [...(Array.isArray(review.regressions) ? review.regressions : []), ...sh.regressions]; }
        first = review;
        d = decide(review, big && repair ? { ...ctx, coverageGate: { min: reviewMinCoverage, extra: covered } } : ctx);
        if (review && big) { const cov = reviewCoverage(d.review ?? review, files, IGNORE, covered); lastCoverage = cov; ev({ event: "REVIEW_COVERAGE", round: reviewN, files_changed: cov.changed, files_reviewed: cov.reviewed, ratio: Number(cov.ratio.toFixed(3)), uncited: cov.uncited.slice(0, 50), shards: reviewShards(reviewedFilesOf(files), reviewShardFiles).length }); }
        if (d.converted?.length) effective = convertDelivered(effective, d.converted); // #5365: a defer row the review found delivered is judged as deliver
        firstReply ??= d.state;
        if (d.review) review = d.review;
        ev({ event: "CONFORMANCE", round: reviewN, state: d.state, failures: d.failures.map((x) => x.code), mode: shadow ? "shadow" : "enforce" });
        const cmp = selfReviewCompared ? null : compareSelfReview(readSelfReview(result), d); // #4374: once, on the first judgement
        if (cmp) { selfReviewCompared = true; ev({ event: cmp.agreed ? "SELF_REVIEW_AGREED" : "SELF_REVIEW_DISAGREED", reviewer: cmp.reviewer, self_no: cmp.self_no, failures: d.failures.map((x) => x.code) }); }
        if (!d.state.startsWith("review.")) return d;
      }
      return d;
    }
    /**
     * #4397: one independent adversarial verifier call per head: fresh context, read-only, never the builder's model, result
     * or notes. Returns the failures to enforce ([] in shadow, on an empty diff or on a verifier error, which is an anomaly).
     */
    const verifiedHeads = new Map();
    let verifierRun = null, verifyN = 0;
    async function runVerifier() {
      const head = String(await git(["rev-parse", "HEAD"])).trim();
      if (verifiedHeads.has(head)) return verifiedHeads.get(head);
      const diff = String(await git(["diff", `${base}...HEAD`]));
      const run = { mode: relaxations.length ? "enforce" : verifierCfg.mode, head, findings: [], model: null, swapped: false, cost_usd: 0 };
      if (!diff.trim()) run.skipped = "empty_diff";
      else {
        const bytes = Buffer.byteLength(diff, "utf-8");
        const stat = bytes > REVIEW_DIFF_MAX_BYTES ? String(await git(["diff", "--stat=200", `${base}...HEAD`]).catch(() => "")) : "";
        const listed = new Set(String(await git(["ls-files"]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean));
        const callers = await callersOf({ symbols: changedSymbols(diff), gitGrep: git, ignore: IGNORE });
        Object.assign(run, pickVerifierModel({ configured: verifierCfg.model, builderModel, builderReported: [...impl.models, ...(route?.tier === "mid" ? [route.model] : [])] }));
        const { maxMs, maxTurns } = verifierBudget(bytes);
        try {
          await renew();
          const rr = await callRunner({ role: "verifier", issue, cwd: wt, model: run.model, resume: null, system: VERIFIER_SYSTEM, readOnly: true, maxMs, maxTurns, apiEligible: bytes <= REVIEW_DIFF_MAX_BYTES && !relaxations.length,
            prompt: verifierPrompt({ issue: iss, comments: trustedComments, contract: effective, diff, stat, base, files, callers, relaxations, areaProps: areaPropsBlock(areasOf(files)) }) });
          await renew();
          await attempt("verify", ++verifyN, rr, null, "verifier");
          run.findings = parseVerifierFindings(rr?.text, { pathExists: (x) => listed.has(x) });
          run.cost_usd = num(rr?.costUsd) ?? 0;
        } catch (e) {
          if (e?.deferUsageLimit || e?.deferCode === OUTCOME_CODES.BACKEND_AUTH || e?.deferCode === OUTCOME_CODES.BACKEND_CLI_FAILED || (e?.issueCap && run.mode === "enforce")) throw e; // #5168: a login failure (backend.auth) is not swallowed as a verifier error
          run.error = String(e?.code || e?.message || e).split("\n")[0].slice(0, 200);
          T.anomalies.push(`Independent verifier failed at ${head.slice(0, 12)}: ${run.error}`);
        }
      }
      const failures = run.mode === "enforce" ? findingsToFailures(run.findings) : [];
      ev({ event: "VERIFIER", mode: run.mode, head, model: run.model, swapped: run.swapped, findings: run.findings.length, cost_usd: run.cost_usd, implement_cost_usd: impl.cost,
        ratio: impl.cost > 0 ? Math.round((run.cost_usd / impl.cost) * 1000) / 1000 : null, ...(run.skipped ? { skipped: run.skipped } : {}), ...(run.error ? { error: run.error } : {}) });
      if (run.findings.length) T.decisions.push(`Independent verifier (${run.mode}) found ${run.findings.length} defect(s): ${run.findings.slice(0, 3).map((f) => `${f.file}:${f.line}`).join(", ")}`);
      verifiedHeads.set(head, failures);
      verifierRun = run;
      return failures;
    }
    const verifierSection = () => { const n = renderVerifierNote(verifierRun); return n ? `\n\n${n}` : ""; };
    /** #4323: rerun once each validate command the builder recorded as failed, with the lane env; {[id]: {rc, output}} or null. */
    /** #5005: a frozen forgedock entry-point path missing on this host is replaced by this install's own. */
    const forgedockResolved = (c) => resolveForgedockPaths(String(c), { exists: existsSync, checksCli: CHECKS_CLI, forgedockCli: FORGEDOCK_CLI });
    async function rerunFailedValidatesRaw(contract, { ciVerified = false } = {}) {
      if (!io.runCommand) return null;
      const runs = Array.isArray(result?.validation) ? result.validation : [], out = {};
      const env = laneEnv();
      for (const v of contract.validate ?? []) {
        const r = runs.find((x) => x?.id === v.id);
        // #5728: an entry with no recorded result (or ci:true without an exit) is run by the engine unless the head is CI-verified
        const noRow = !r || (r.ci === true && r.exit === undefined);
        if (noRow ? ciVerified : r.exit === undefined || r.exit === 0) continue;
        let x;
        try { x = await heavyStep("precheck", async () => (await runWithTimeoutRetry((timeoutMs) => io.runCommand({ command: forgedockResolved(v.command), cwd: wt, timeoutMs, env }), vcfg.precheckTimeoutSeconds * 1000)).r); } catch (e) { x = { rc: 127, output: String(e?.message ?? e) }; }
        // #4761: a runner usage error (vitest -q) is the frozen command's defect: try the normalised command once
        const fixed = cliUsageError(x ?? {}) ? normalizeRunnerCommand(v.command) : null;
        if (fixed && fixed !== String(v.command)) {
          try { x = await heavyStep("precheck", async () => (await runWithTimeoutRetry((timeoutMs) => io.runCommand({ command: forgedockResolved(fixed), cwd: wt, timeoutMs, env }), vcfg.precheckTimeoutSeconds * 1000)).r); } catch (e) { x = { rc: 127, output: String(e?.message ?? e) }; }
          const note = `Validate ${v.id} hit a runner usage error; reran normalised (\`${fixed}\`): exit ${x?.rc}`;
          if (!T.decisions.includes(note)) T.decisions.push(note);
        }
        // #5653: a stale generated artifact (base drift) is mechanical: base-sync (a clean merge of the lane tip), then the repo's configured regenerate command, then one rerun
        if (x && x.rc !== 0 && x.rc !== 124 && isDriftFailure(x.output)) {
          try {
            const rerunV = async () => await heavyStep("precheck", async () => (await runWithTimeoutRetry((timeoutMs) => io.runCommand({ command: forgedockResolved(v.command), cwd: wt, timeoutMs, env }), vcfg.precheckTimeoutSeconds * 1000)).r);
            let note = "";
            if (Number(String(await git(["rev-list", "--count", `HEAD..${base}`]).catch(() => "0")).trim()) > 0) {
              try { await git(["merge", "--no-edit", base]); note = `base-synced onto ${base}`; } catch { await git(["merge", "--abort"]).catch(() => {}); }
              if (note) { const again = await rerunV(); if (again?.rc === 0) { x = again; T.decisions.push(`Validate ${v.id} failed on a stale generated artifact; ${note} and the rerun passed (base drift, not a conformance failure)`); } }
            }
            if (validateRegenerate && x.rc !== 0) {
              const status = async () => String(await git(["status", "--porcelain"]).catch(() => "")).split("\n").filter(Boolean);
              const before = new Set(await status());
              await heavyStep("precheck", () => io.runCommand({ command: forgedockResolved(validateRegenerate), cwd: wt, timeoutMs: vcfg.precheckTimeoutSeconds * 1000, env }));
              const added = (await status()).filter((l) => !before.has(l)); // regeneration must leave nothing new to commit: the lane's diff stays its own
              if (!added.length) {
                const again = await rerunV();
                if (again?.rc === 0) { x = again; T.decisions.push(`Validate ${v.id} failed on a stale generated artifact; ${note ? `${note}, ` : ""}\`${validateRegenerate}\` then a rerun passed (base drift, not a conformance failure)`); }
              } else for (const l of added.filter((l) => /^ M /.test(l))) await git(["checkout", "--", l.slice(3)]).catch(() => {}); // undo only the files regeneration modified
            }
          } catch { /* fail-open: the original failure stands */ }
        }
        out[v.id] = { rc: Number.isInteger(x?.rc) ? x.rc : 1, output: String(x?.output ?? ""), ...(noRow ? { engine: true } : {}) };
      }
      const engineRan = Object.entries(out).filter(([, x]) => x.engine);
      if (engineRan.length) T.decisions.push(`Validate ${engineRan.map(([id]) => id).join(", ")} had no recorded result: the engine ran ${engineRan.length > 1 ? "them" : "it"} (exit ${engineRan.map(([, x]) => x.rc).join(", ")})`);
      if (Object.keys(out).length) ev({ event: "VALIDATE_RERUN", runs: Object.entries(out).map(([id, x]) => ({ id, rc: x.rc, ...(x.engine ? { engine: true } : {}) })) });
      return out;
    }
    /** #4693: select the guards this diff intersects and rerun their base test files; zero cost when none is selected. Best effort: an error skips the gate. */
    let guardSel = [], guardNoted = "", laneRemoved = []; let guardEv = null; // #5752: laneRemoved: the lane's deleted paths, for mechanism-retired guards // #4705: this pass's guard_run event, emitted by the caller once the added wall time is known
    async function guardGate(files) {
      let sel = [], r = null; guardEv = null;
      const tLoad = Date.now(); let loadMs = 0;
      try {
        const guards = await (o.loadGuards ?? loadGuards)({ repo, gh: (a) => io.gh(a) });
        loadMs = Date.now() - tLoad; // #6684: the register load is part of the gate's added wall time
        const picked = guards.length ? await selectGuards({ guards, files, git: (a) => git(a), base }) : { selected: [], mergeBase: null };
        sel = picked.selected; guardSel = sel;
        if (!sel.length) return [];
        r = await runGuards({ selected: sel, mergeBase: picked.mergeBase, contract: effective, guardCommand: vcfg.guardCommand, git: (a) => git(a), runCommand: (a) => io.runCommand(a), cwd: wt, env: laneEnv(), parallelism: Number(process.env.FORGE_HOST_PARALLELISM) || 2, ...(o.guardFs ? { fs: o.guardFs } : {}) });
      } catch (e) { T.anomalies.push(`Guard gate skipped: ${String(e?.message ?? e).split("\n")[0].slice(0, 160)}`); guardEv = { event: "guard_run", selected: sel.map((x) => x.guard.issue), ran: 0, broken: 0, skipped: 0, wall_ms: 0, error: true }; return []; }
      const note = `Guard gate selected ${sel.map((x) => `#${x.guard.issue} (${x.reason})`).join("; ")}${r.skipped.length ? `; skipped: ${r.skipped.join("; ")}` : ""}${r.failures.length && shadow ? "; shadow: would block" : ""}`;
      if (note !== guardNoted) { guardNoted = note; T.decisions.push(note); }
      const weak = weakGuardNotes(r.runs); // #5752: a broken weak guard (literal-presence test) is a review note, not a park
      guardEv = { event: "guard_run", selected: sel.map((x) => x.guard.issue), reasons: Object.fromEntries(sel.map((x) => [x.guard.issue, x.reason])), batches: r.batches, load_ms: loadMs, ran: r.runs.length, broken: r.failures.length, weak: weak.length, skipped: r.skipped.length, wall_ms: r.ms };
      gateRec("guard", r.failures.length ? "block" : "pass"); // #6208
      for (const f of r.failures) ev({ event: "guard_broken", guard: f.guard, test: f.test });
      for (const w of weak) { ev({ event: "guard_weak", guard: w.guard, test: w.test }); if (!T.decisions.includes(w.note)) T.decisions.push(w.note); }
      return r.failures;
    }
    /** Precheck then review, on the current result and changed files (also the base-sync re-review). */
    /** #4769: default-off keys the diff adds to the forge.yaml `rollouts` registry; [] when none is declared. */
    async function newOffKeysOf() {
      const cfg = readRollouts(wt);
      return cfg ? detectNewOffKeys(cfg, String(await git(["diff", "-U0", `${base}...HEAD`, "--", ...cfg.files]).catch(() => ""))) : [];
    }
    /** #5285: interactive UI files changed, whether a real-browser (e2e) check is configured for them, and whether a declared risk path is hit. */
    function uiBrowserOf(fs) {
      const ui = uiInteractiveChanged(fs);
      if (!ui.length) return null;
      const want = e2eWanted({ cfg: vcfg.e2e, files: fs, contract: effective });
      if (!want.run) T.decisions.push(`Real-browser check skipped for interactive UI change (${ui.slice(0, 3).join(", ")}): ${want.reason} (#5285)`);
      return { files: ui, ran: want.run, reason: want.reason, highRisk: riskPathHits(ui, riskPaths).length > 0 };
    }
    /** #5436: a review started beside guard+precheck is dropped on every return that does not reach the reviewer. */
    async function gate() {
      try { return await gateRun(); } finally { specReview?.discard(); specReview = null; }
    }
    async function gateRun() {
      await refreshIssue("conformance");
      result = (await readResult()) ?? result;
      files = await changedFiles();
      gateRan = true;
      // #4398: a diff touching a declared review.risk_paths glob makes this lane enforce from here on (sticky)
      const hits = shadow ? riskPathHits(files, riskPaths) : [];
      if (hits.length) {
        shadow = false; riskEnforced = hits;
        ev({ event: "CONFORMANCE_RISK_ENFORCED", paths: hits });
        T.decisions.push(`Conformance enforced (review.risk_paths): ${hits.slice(0, 10).join(", ")}${hits.length > 10 ? ` and ${hits.length - 10} more` : ""}`);
      }
      // #5099: the domains the diff touches get domain checks in the review; a review.enforce_domains hit enforces (sticky)
      const pd = pathDomains(files, { docs: docsConfig, pages: pagesConfig });
      const dErr = "Review domains unavailable: scripts/review-roster.sh failed; reviewed without domain checks";
      if (pd === null && !T.anomalies.includes(dErr)) T.anomalies.push(dErr);
      domains = pd ?? [];
      const dHits = shadow ? domains.filter((d) => enforceDomains.includes(d)) : [];
      if (dHits.length) {
        shadow = false; riskEnforced = dHits.map((d) => `domain:${d}`);
        T.decisions.push(`Conformance enforced (review.enforce_domains): ${dHits.join(", ")}`);
      }
      if (domainsLogged !== domains.join(",")) {
        domainsLogged = domains.join(",");
        ev({ event: "REVIEW_DOMAINS", domains, enforced: dHits.length ? dHits : undefined, ...(pd === null ? { error: "roster.failed" } : {}) });
      }
      const amendProblems = await amend();
      const gateHead = String(await git(["rev-parse", "HEAD"])).trim();
      const ciVerified = remoteVerify && ciVerifiedHead !== null && ciVerifiedHead === gateHead;
      const hotspots = await hotspotsOf({ base, paths: files }); // #4502
      const rx = await relaxationsOf(files); // #5237
      relaxations = rx.relaxations;
      if (relaxations.length) {
        ev({ event: "RELAXATION_DETECTED", files: [...new Set(relaxations.map((r) => r.file))], count: relaxations.length, negatives: rx.negatives });
        const note = `Relaxation in a declared risk path (${[...new Set(relaxations.map((r) => r.file))].slice(0, 5).join(", ")}): negative tests added ${rx.negatives}; independent verifier enforced`;
        if (!T.decisions.includes(note)) T.decisions.push(note);
      }
      // #5436: the review reads the same committed diff as guard+precheck, so its session starts now; reviewOnce adopts it, any earlier return discards it
      const repro = await reproOf(effective);
      // a precheck that already fails on facts at hand (no engine rerun) would discard the review, so it is not started then
      const early = triggerMode === "enforce" ? null : precheck({ contract: effective, result, changedFiles: files, ignore: IGNORE, ciVerified, frozen, repro, repoHas: repoTracks(String(await git(["ls-files"]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean)) });
      specReview = !early || early.failures.length ? null : startSpeculative(async () => reviewerCall((await reviewPrep()).prompt));
      const gateT0 = now(); let validateMs = 0;
      // #4693: guards run beside the validate rerun
      const validatePhase = phaseLedger.during("validate", async () => ({ runs: await rerunFailedValidatesRaw(effective, { ciVerified }) })).finally(() => { validateMs = now() - gateT0; });
      const [{ runs: validateRuns }, guardFailures] = await Promise.all([validatePhase, guardGate(files)]);
      const regRows = (effective.validate ?? []).filter((v) => v?.regression && validateRuns?.[v.id] && validateRuns[v.id].rc !== 0);
      const regBase = {};
      if (regRows.length && io.runCommand) { // #6115: a regression row failing on a missing module gets the generic install and one rerun; the rest are compared with the base
        const installFor = async (outputs) => {
          const mods = missingPythonModules(outputs.join("\n")).filter((m) => !gatePyTried.has(m)), root = process.getuid?.() === 0;
          for (const m of mods) { gatePyTried.add(m); for (const command of genericInstallCommands({ kind: "python-module", tool: m }, { root })) await io.runCommand({ command, cwd: wt, timeoutMs: 600000, env: laneEnv() }).catch(() => null); }
          return mods;
        };
        const rerunRow = async (v) => { try { const x = await io.runCommand({ command: v.command, cwd: wt, timeoutMs: vcfg.precheckTimeoutSeconds * 1000, env: laneEnv() }); const r = x?.r ?? x; validateRuns[v.id] = { ...validateRuns[v.id], rc: Number.isInteger(r?.rc) ? r.rc : 1, output: String(r?.output ?? "") }; } catch { /* keep the first run */ } };
        const gapRows = regRows.filter((v) => toolGapFailures([validateRuns[v.id]]).length);
        if (gapRows.length) {
          const mods = await installFor(gapRows.map((v) => validateRuns[v.id].output));
          if (mods.length) { ev({ event: "REGRESSION_MODULE_INSTALL", modules: mods }); for (const v of gapRows) await rerunRow(v); }
        }
        const need = regRows.filter((v) => validateRuns[v.id].rc !== 0 && !toolGapFailures([validateRuns[v.id]]).length);
        if (need.length && !isSplit) {
          const br = await heavyStep("precheck", () => runOnBase({ commands: need.map((v) => v.command), git, runCommand: io.runCommand, mergeBase: base, cwd: wt, env: laneEnv(), timeoutMs: vcfg.precheckTimeoutSeconds * 1000 }));
          for (const v of need) { const b = br.find((x) => x.command === v.command); if (b) regBase[v.id] = b; }
        }
      }
      // #5087: forge.yaml topology.route_reachability gates the route handlers this diff adds; unset = no check
      const routeFailures = routeReachability && io.runCommand ? await routeReachabilityFailures({ command: routeReachability, paths: routePathsFromFiles(String(await git(["diff", "--name-only", "--diff-filter=A", `${base}...HEAD`]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean)), run: async ({ command }) => (await io.runCommand({ command, cwd: wt, timeoutMs: vcfg.precheckTimeoutSeconds * 1000, env: laneEnv() }).then((x) => x?.r ?? x)) ?? { rc: 127 } }) : [];
      // #5419: forge.yaml docs: user-facing surfaces need docs, and added /docs links must resolve; unset = no check
      // #5752: forge.yaml outcome_evidence: a touched declared area needs a before/after on recorded real inputs; unset = no check
      const outcomeFail = outcomeEvidenceConfig ? outcomeEvidenceFailures({ cfg: outcomeEvidenceConfig, files, result, contract: effective, exists: (p) => existsSync(join(wt, p)), checks: effective.requirements?.some((r) => r.disposition === "post-deploy") ? await rawChecksAt(git, [base, "HEAD"]) : null }) : [];
      // #5428: forge.yaml pages: a public page needs design, SEO and GEO briefs and passes the deterministic page checks; unset = no check
      const addedNow = String(await git(["diff", "--name-only", "--diff-filter=A", `${base}...HEAD`]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean); // #5648: new vs modified pages
      // #5770: forge.yaml pages.capture: the engine renders the changed routes (no browser in the builder session) and uploads the shots; once per head
      // #7055: the routes come from the changed pages, the pages shared changes reach, or the fallback set; always logged, once per head
      if (pagesConfig?.capture && io.runCommand) {
        const headSha = String(await git(["rev-parse", "HEAD"]).catch(() => "")).trim();
        if (!headSha || captureScope?.sha !== headSha) {
          const tracked = String(await git(["ls-files"]).catch(() => "")).split("\n").filter(Boolean);
          captureScope = { sha: headSha, ...captureRoutes({ files, cfg: pagesConfig, design: designConfig, tracked, read: (p) => { try { return readFileSync(join(wt, p), "utf8"); } catch { return null; } } }) };
          captureScope.note = captureRoutesNote(captureScope, pagesConfig.capture_max);
          ev({ event: "PAGE_CAPTURE_ROUTES", source: captureScope.source, routes: captureScope.routes, dropped: captureScope.dropped, notes: captureScope.notes });
          if (!T.decisions.includes(captureScope.note)) T.decisions.push(captureScope.note);
        }
        if (captureScope.routes.length && (pageVisual?.sha !== headSha || pageVisual.errors.length)) {
          const capDir = join(osTmpdir(), `forge-visual-${runId}`) /* outside the worktree: the lane commits .forge-lean */, runIn = ({ command, env }) => io.runCommand({ command, cwd: wt, timeoutMs: vcfg.precheckTimeoutSeconds * 1000, env: { ...laneEnv(), ...env } });
          rmSync(capDir, { recursive: true, force: true }); // an earlier head's files must never pass as this one's
          pageVisual = { sha: headSha, ...(await captureVisualCheck({ cfg: pagesConfig, routes: captureScope.routes, dir: capDir, run: runIn, read: (p) => { try { return readFileSync(p); } catch { return null; } }, publish: (fs_) => publishToRef({ run: runIn, dir: capDir, files: fs_, slug: repo, runId }) })) };
          ev({ event: "PAGE_CAPTURE", captured: pageVisual.rows.map((r) => r.route), skipped: pageVisual.skipped, errors: pageVisual.errors });
          if (pageVisual.skipped.length) T.decisions.push(`Visual check: affected route(s) that did not render here, not blocking: ${[...new Set(pageVisual.skipped.map((s) => s.route))].join(", ")} (${pageVisual.skipped[0].error})`);
        }
      }
      const bugFixIssue = (iss?.labels ?? []).some((l) => /^(?:type:)?bug$|^(?:priority:)?p[01]$/i.test(typeof l === "string" ? l : l?.name ?? "")); // #5729: a bug fix is not forced through design for attribute edits
      const pInh = designConfig ? await inheritedDesign() : { comments: [], labels: [] }; // #6596
      const captures = captureScope ? { ...(pageVisual?.sha === captureScope.sha ? pageVisual : {}), shows: captureScope.shows, deleted: captureScope.deleted } : null; // #7064: which changed files this head's captures are evidence for
      const pageFail = pagesConfig ? await pageFailures({ cfg: pagesConfig, files, result, captures, exists: (p) => existsSync(join(wt, p)), added: addedNow, bugFix: bugFixIssue, remoteNoCapture: o.placement?.where === "remote" && !pagesConfig?.capture, diff: String(await git(["diff", "-U0", `${base}...HEAD`]).catch(() => "")), tracked: String(await git(["ls-files"]).catch(() => "")).split("\n").filter(Boolean), readFile: (p) => { try { return readFileSync(join(wt, p), "utf8"); } catch { return ""; } }, designApproved: designLabelApproved(iss?.labels) || pInh.labels.length > 0 || designSpecApproved([...(iss?.comments ?? []).filter(isTrustedIssueComment), ...pInh.comments]), run: io.runCommand ? async ({ command }) => (await io.runCommand({ command, cwd: wt, timeoutMs: vcfg.precheckTimeoutSeconds * 1000, env: laneEnv() }).then((x) => x?.r ?? x)) ?? { rc: 127 } : null }) : [];
      // #5330: forge.yaml design.routes (opt-in, blocking only): a user-visible page needs an approved spec and passes the deterministic visual critique
      const designFail = [...specRouteRows({ files, cfg: designConfig, comments: (iss?.comments ?? []).filter(isTrustedIssueComment), added: addedNow }), ...designFailures({ cfg: designConfig, files, added: addedNow, bugFix: bugFixIssue, covered: pagesConfig?.require?.includes("design") ? [...pageFiles(files, pagesConfig, { readFile: (p) => { try { return readFileSync(join(wt, p), "utf8"); } catch { return ""; } } }), ...designOnlyFiles(files, pagesConfig)] : [], diff: String(await git(["diff", "-U0", `${base}...HEAD`]).catch(() => "")), specs: designSpecOk({ comments: [...(iss?.comments ?? []).filter(isTrustedIssueComment), ...pInh.comments], labels: [...(iss?.labels ?? []), ...pInh.labels], cfg: designConfig }), readFile: (p) => { try { return readFileSync(join(wt, p), "utf8"); } catch { return ""; } }, shots: Array.isArray(result?.page_gate?.screenshots) ? result.page_gate.screenshots : [], captures, exists: (p) => existsSync(join(wt, p)) })]; // #6952: require_visual_check needs real screenshot refs at every viewport, no remote no-capture exemption
      // #5284: forge.yaml topology.prod_parity: declared production-only surfaces this diff touches need a check result or a justification
      const parityRules = parseProdParity(prodParity);
      if (pagesConfig) gateRec("page", pageFail?.length ? "block" : "pass"); // #6208
      if (designConfig) gateRec("design", designFail.length ? "block" : "pass"); // #6208
      const prodParityFailures = parityRules.length && io.runCommand ? await prodParityOf({ rules: parityRules, changedFiles: files, result, run: async ({ command }) => (await io.runCommand({ command, cwd: wt, timeoutMs: vcfg.precheckTimeoutSeconds * 1000, env: laneEnv() }).then((x) => x?.r ?? x)) ?? { rc: 127 } }) : [];
      // #6280: forge.yaml launch_surfaces: the repo's own checkers for touched surfaces; advisory only (decision line; the ledger row is "block" when a check fired, but nothing blocks the lane)
      if (launchSurfaces && io.runCommand) {
        const lsNotes = await launchSurfaceNotes({ cfg: launchSurfaces, changedFiles: files, run: async ({ command }) => (await io.runCommand({ command, cwd: wt, timeoutMs: vcfg.precheckTimeoutSeconds * 1000, env: laneEnv() }).then((x) => x?.r ?? x)) ?? { rc: 127 } }).catch(() => []);
        noteAdvisory(lsNotes.filter((n) => n.outcome === "advisory").map((n) => ({ code: "launch_surfaces", kind: n.surface, detail: n.detail })));
        if (lsNotes.length) gateRec("launch_surfaces", lsNotes.some((n) => n.outcome === "advisory") ? "block" : "pass");
      }
      // #5338: a declared interface whose provider and consumer no longer agree (route, signature, payload) is flagged at lane review
      const seamRecs = [...readDecisionIndex(repo), ...pendingDecisions].filter((r) => r.seam);
      const ls = seamRecs.length ? String(await git(["ls-files"]).catch(() => "")).split("\n").filter(Boolean) : [];
      const seamFail = seamRecs.length ? seamFailures({ records: seamRecs, changedFiles: files, read: (p) => { try { return readFileSync(join(wt, p), "utf8"); } catch { return ""; } }, list: () => ls, superseded: pendingDecisions.map((d) => d.supersedes).filter(Boolean) }) : [];
      // #4705: only the part not hidden behind the validate rerun; 0 when the gate errored or skipped
      const guardRunMs = guardEv && !guardEv.error ? Math.max(0, now() - gateT0 - validateMs) : 0;
      guardAddedMs += guardRunMs;
      if (guardEv) ev({ ...guardEv, added_wall_ms: guardRunMs });
      const repoHas = (validateRuns && Object.keys(validateRuns).length) ? repoTracks(String(await git(["ls-files"]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean)) : undefined;
      const removedPaths = effective.mechanisms?.length ? await removedPathsOf(git, base) : []; // #4990; #5752: a mechanism supersedes retires deleted guard tests
      laneRemoved = removedPaths ?? [];
      const baselineRuns = [];
      for (const b of matchBaselines(files, vcfg.baselines)) { // #5448: project baseline suites for the changed paths, enforced
        let x;
        try { x = await heavyStep("precheck", async () => (await runWithTimeoutRetry((timeoutMs) => io.runCommand({ command: b.run, cwd: wt, timeoutMs, env: laneEnv() }), vcfg.precheckTimeoutSeconds * 1000)).r); } catch (e) { x = { rc: 127, output: String(e?.message ?? e) }; }
        baselineRuns.push({ ...b, rc: Number.isInteger(x?.rc) ? x.rc : 1, output: String(x?.output ?? "") });
      }
      if (baselineRuns.length) ev({ event: "BASELINES_RUN", runs: baselineRuns.map((b) => ({ run: b.run, rc: b.rc })) });
      let baselineRows = [];
      { // #6115: a failing baseline suite is classified: tool gap (install, rerun once, else env.tool_missing), also red on base (recorded), or lane-own (blocking)
        let bad = baselineRuns.filter((b) => b.rc !== 0);
        if (bad.length && io.runCommand) {
          const gapB = bad.filter((b) => toolGapFailures([b]).length);
          const mods = missingPythonModules(gapB.map((b) => b.output).join("\n")).filter((m) => !gatePyTried.has(m)), root = process.getuid?.() === 0;
          for (const m of mods) { gatePyTried.add(m); for (const command of genericInstallCommands({ kind: "python-module", tool: m }, { root })) await io.runCommand({ command, cwd: wt, timeoutMs: 600000, env: laneEnv() }).catch(() => null); }
          if (mods.length) {
            ev({ event: "BASELINE_MODULE_INSTALL", modules: mods });
            for (const b of gapB) { try { const x = await io.runCommand({ command: b.run, cwd: wt, timeoutMs: vcfg.precheckTimeoutSeconds * 1000, env: laneEnv() }); const r = x?.r ?? x; b.rc = Number.isInteger(r?.rc) ? r.rc : 1; b.output = String(r?.output ?? ""); } catch { /* keep */ } }
            bad = baselineRuns.filter((b) => b.rc !== 0);
          }
          const nonGap = bad.filter((b) => !toolGapFailures([b]).length);
          const br = nonGap.length && !isSplit ? await heavyStep("precheck", () => runOnBase({ commands: nonGap.map((b) => b.run), git, runCommand: io.runCommand, mergeBase: base, cwd: wt, env: laneEnv(), timeoutMs: vcfg.precheckTimeoutSeconds * 1000 })) : [];
          const cls = classifyFailingRuns({ failed: bad, baseRuns: br });
          for (const b of cls.baseRed) { const note = `Baseline suite \`${b.run}\` also fails on ${base}: base-red, recorded, not blocking (#6115)`; if (!T.decisions.includes(note)) T.decisions.push(note); ev({ event: "BASELINE_BASE_RED", run: b.run }); }
          baselineRows = [...baselineFailures(cls.laneOwn), ...baselineEnvFailures(cls.env)];
        } else baselineRows = baselineFailures(baselineRuns);
      }
      const pc = precheck({ baselineFailures: baselineRows, baseRuns: regBase, contract: effective, result, changedFiles: files, ignore: IGNORE, ciVerified, repro: (adequacyIn.repro = repro), validateRuns, repoHas, frozen, guardFailures, coupledFailures: await coupledOf(files), relaxationFailures: relaxationFailures(rx), routeFailures, outcomeEvidenceFailures: outcomeFail, pageFailures: [...pageFail, ...designFail], seamFailures: seamFail, prodParityFailures, newOffKeys: await newOffKeysOf(), uiBrowser: uiBrowserOf(files), removedPaths });
      // #5447: an install failure for a package the changed files import blocks (env.tool_missing); unrelated ones are logged
      const depFail = depInstallFailures({ results: depResults, changedFiles: files });
      for (const l of depFail.logged) if (!T.decisions.includes(l)) T.decisions.push(l);
      pc.failures.push(...depFail.block);
      if (vcfg.testPolicy) { // #6715: verify.test_policy: naming and fails-on-base for the tests this lane added or changed
        try {
          const names = (t) => String(t ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
          const added = names(await git(["diff", "--name-only", "--diff-filter=A", `${base}...HEAD`]).catch(() => "")).filter(isTestPath);
          const tests = [...new Set([...added, ...names(await git(["diff", "--name-only", "--diff-filter=M", `${base}...HEAD`]).catch(() => "")).filter(isTestPath)])];
          const cmds = new Map(tests.map((t) => [t, commandFor(t, effective, vcfg.guardCommand)]).filter(([, c]) => c));
          let baseResult = { passing: [] };
          if (issueNamedTests(added, vcfg.testPolicyPatterns).length === 0 && cmds.size && io.runCommand) {
            const seed = tests.filter((t) => cmds.has(t)).map((path) => ({ path, content: readFileSync(join(wt, path), "utf8") }));
            const rows = await runOnBase({ commands: [...cmds.values()], seed, git, runCommand: io.runCommand, mergeBase: base, cwd: wt, env: laneEnv(), timeoutMs: vcfg.precheckTimeoutSeconds * 1000 });
            baseResult = await failsOnBase({ tests: [...cmds.keys()], runBase: async (t) => rows.find((r) => r.command === cmds.get(t)) });
          }
          const pol = evaluateTestPolicy({ mode: vcfg.testPolicy, added, changedTests: tests, patterns: vcfg.testPolicyPatterns, baseResult });
          ev({ event: "test_policy", mode: vcfg.testPolicy, violations: pol.violations.map((v) => `${v.kind}:${v.path}`) });
          if (pol.violations.length) T.decisions.push(`Test policy (${vcfg.testPolicy}): ${pol.violations.map((v) => v.detail).join("; ")}`);
          if (pol.block) pc.failures.push(...pol.violations.map((v) => ({ code: OUTCOME_CODES.CONFORMANCE_UNIMPLEMENTED, kind: "test_policy", detail: v.detail })));
        } catch (e) { T.anomalies.push(`Test policy skipped: ${String(e?.message ?? e).split("\n")[0].slice(0, 160)}`); }
      }
      // #5447: a test that could not run gets one provisioning pass (dependencies, pytest) and a fresh gate before the lane is given up
      const unrun = pc.failures.filter((f) => ["validate_env", "repro_env", "dep_install"].includes(f.kind));
      const wantsPytest = unrun.some((f) => /pytest/.test(`${f.tool ?? ""} ${f.detail}`));
      if (unrun.length && !gateProvisioned && (io.deps?.prepare || (wantsPytest && io.runCommand))) {
        gateProvisioned = true;
        try {
          if (io.deps?.prepare) { const rp = await io.deps.prepare({ wt, repoKey: depcacheNamespace({ repo, fallback: repoKey(cwd) }), env: toolchain?.env ?? undefined }); depResults = Array.isArray(rp) ? rp : []; }
          if (wantsPytest && io.runCommand) await io.runCommand({ command: "python3 -m pip install --user --quiet pytest", cwd: wt, timeoutMs: 180000, env: laneEnv() });
        } catch { /* the rerun below reports what is still missing */ }
        ev({ event: "GATE_PROVISIONED", kinds: [...new Set(unrun.map((f) => f.kind))] });
        return await gate();
      }
      T.tests = testRunSummary({ contract: effective, failures: pc.failures, repro: repro });
      // #4350: a scope-check validate stale only by amended deliverables is judged by the engine's scope gate instead
      if (pc.superseded?.length) {
        ev({ event: "VALIDATE_SUPERSEDED", runs: pc.superseded });
        const note = `Scope-check validate ${pc.superseded.map((x) => x.id).join(", ")} superseded by the scope gate (amended: ${[...new Set(pc.superseded.flatMap((x) => x.files))].join(", ")})`;
        if (!T.decisions.includes(note)) T.decisions.push(note);
      }
      // #4527: name the validate ids CI verified instead of a local run
      if (pc.ciCovered?.length) {
        ev({ event: "VALIDATE_CI_VERIFIED", ids: pc.ciCovered, head: gateHead });
        const note = `Validate ${pc.ciCovered.join(", ")} verified by CI at ${gateHead.slice(0, 12)} (no local result)`;
        if (!T.decisions.includes(note)) T.decisions.push(note);
      }
      // report-only: a deliver requirement whose test never ran green is named, not judged on prose
      const unverified = unverifiedRequirements(effective, { runs: result?.validation, reruns: validateRuns, ciCovered: pc.ciCovered, readFile: (f) => readFileSync(join(wt, f), "utf8") });
      if (unverified.length) {
        ev({ event: "REQUIREMENT_UNVERIFIED", ids: unverified.map((u) => u.id) });
        const note = `Unverified (no executed evidence test): ${unverified.map((u) => u.id).join(", ")}`;
        if (!T.decisions.includes(note)) T.decisions.push(note);
      }
      let mutBlock = [];
      if (conformanceMutation === "report" && io.runCommand) { // #4913: report-only unless conformance_kinds enforces the kind
        const m = await phaseLedger.during("validate", () => runMutationCheck({ targets: mutationTargets(effective, { runs: result?.validation, reruns: validateRuns, ciCovered: pc.ciCovered, readFile: (f) => readFileSync(join(wt, f), "utf8") }), files, base, git: (a) => git(a), runCommand: (a) => io.runCommand(a), cwd: wt, env: laneEnv(), tmp: runTmp ?? undefined }));
        adequacyIn.mutation = m.results;
        const mf = mutationFailures(m.results);
        if (m.results.length || m.skipped) ev({ event: "REQUIREMENT_MUTATION_SURVIVED", ids: mf.map((f) => f.detail.split(" ")[0]), checked: m.results.length, skipped: m.skipped || undefined });
        if (mf.length) {
          mutBlock = blockingFailures(mf, { shadow: true, kinds: { [MUTATION_SURVIVED]: "shadow", ...kinds } }).block;
          const note = `Mutation check: evidence test still passes with the change reverted for ${mf.map((f) => f.detail.split(" ")[0]).join(", ")}${mutBlock.length ? "" : " (shadow: not blocking)"}`;
          if (!T.decisions.includes(note)) T.decisions.push(note);
        }
      }
      // #5449: test adequacy per requirement; missing blocks a bug lane, weak gets one builder resume
      const adqEv = { runs: result?.validation, reruns: validateRuns, ciCovered: pc.ciCovered };
      // enforced on a bug lane with lean.repro_test on, unless the plan declared the bug untestable (repro_test "none" with a reason)
      Object.assign(adequacyIn, adqEv, { bug: reproOn() && effective.repro_test !== "none" });
      adequacy = testAdequacyRows(effective, { ...adqEv, mutation: adequacyIn.mutation, repro: adequacyIn.repro });
      adequacyTel = testAdequacyTelemetry(effective, adequacy, { repro: adequacyIn.repro, mutation: adequacyIn.mutation, regression: regressionRan(effective, adequacyIn) });
      // an environment or repro-verdict failure is settled first (already-fixed, env.repro_unrunnable): adequacy never mixes into it
      const adqFail = pc.failures.some((f) => ENV_CODES.includes(f.code) || String(f.kind ?? "").startsWith("repro")) ? [] : testAdequacyFailures(adequacy, { bug: adequacyIn.bug, firstRound: resumes === 0 });
      Object.assign(verifyFacts, { precheck: pc.failures, amendments: [], hotspots: Boolean(hotspots && hotspots.enabled !== false && Array.isArray(hotspots.files)) });
      // #4323/#4334: a missing host tool or module, or a repro test the harness could not run, is an environment error:
      // never a conformance failure, never a builder resume
      // #6083: environment codes are advisory too (CI decides); only a repo that sets the code to enforce parks on them
      const preSplit = splitAdvisory([...pc.failures, ...mutBlock, ...adqFail], { enforce: enforcedKinds() });
      noteAdvisory(preSplit.advisory);
      const envFails = preSplit.block.filter((f) => ENV_CODES.includes(f.code));
      const pre = preSplit.block.filter((f) => !ENV_CODES.includes(f.code));
      if (pre.length) ev({ event: "PRECHECK", failures: pre.map((f) => f.code) });
      // #5080: the repro already passes on the base and the diff changes no source: the fix is on the base, not missing
      if (alreadyFixedOnBase(pre, files, IGNORE)) return { state: "already-fixed", by: "precheck", failures: pre };
      if (pre.length && !recording()) return { state: "nonconforming", by: "precheck", failures: pre };
      // shadow: the builder's own failed checks block before any reviewer tokens are spent (#4160)
      const hard = recording() ? blockingOf(pre, SHADOW_PRE_BLOCKS).block : [];
      if (hard.length) return { state: "nonconforming", by: "precheck", failures: hard, would: "nonconforming", wouldFail: pre, reviewState: null };
      if (envFails.length) return { state: "environment", by: "precheck", failures: envFails };
      // #4273: deterministic review trigger; off computes nothing, shadow logs and always reviews, enforce skips when untriggered
      if (triggerMode !== "off") {
        let t = null;
        try { t = computeTrigger({ files, riskPaths, structure, hotspots, gates: { precheckFailures: pre, checkCommandsFailing, ciFellBack }, contract: effective }); } catch { /* fall back to reviewing */ }
        const skip = triggerMode === "enforce" && t?.would_skip === true;
        ev({ event: "REVIEW_TRIGGER", mode: triggerMode, would_skip: t ? t.would_skip : false, reasons: t ? t.reasons.map((r) => r.code) : ["trigger.error"], skipped: skip });
        if (skip) {
          triggerSkipped = true;
          return { state: "conforms", by: "trigger", failures: [], ...(recording() ? { would: "conforms", wouldFail: [], reviewState: null } : {}) };
        }
        triggerSkipped = false;
      }
      let d = await reviewOnce();
      { // #5468: a lone e2e_unverified on production-only rows converts to post-deploy checks and the lane continues instead of parking
        const ids = d.state === "nonconforming" ? loneE2eRows(d.failures) : null;
        const cv = ids ? autoPostDeployE2e(effective, ids) : null;
        if (cv && cv.converted.length === ids.length) {
          for (const x of cv.converted) if (x.check) genChecks[x.check] = x.entry;
          effective = deferChecklessPostDeploy(cv.contract).contract; // #5524: checkless rows route to the orchestrator
          await persistGenChecks();
          T.decisions.push(`FORGE:DECISION e2e_unverified on ${ids.join(", ")} converted to post-deploy ${cv.converted.map((x) => x.check ?? "checkless").join(", ")}: the observable is production-only`);
          d = { state: "conforms", failures: [], review: d.review ?? review, by: "review" };
        }
      }
      if (d.state === "conforms" || d.state === "nonconforming") { // #5449: the reviewer's test_adequacy judgment joins the engine's rows
        adequacy = testAdequacyRows(effective, { ...adequacyIn, mutation: adequacyIn.mutation, review });
        adequacyTel = testAdequacyTelemetry(effective, adequacy, { repro: adequacyIn.repro, mutation: adequacyIn.mutation, regression: regressionRan(effective, adequacyIn) });
        const seen = new Set(pre.map((f) => f.detail));
        const more = testAdequacyFailures(adequacy, { bug: adequacyIn.bug, firstRound: resumes === 0 }).filter((f) => !seen.has(f.detail));
        if (more.length) d = { state: "nonconforming", failures: [...(d.state === "nonconforming" ? d.failures : []), ...more], by: "review", review };
      }
      // #4397: the verifier runs only on a change every gate and the reviewer passed; in enforce its findings block
      if ((verifierCfg.mode !== "off" || relaxations.length) && d.state === "conforms" && !pre.length) { // #5237: a relaxation lane always gets the independent second look
        const vf = await runVerifier();
        if (vf.length) d = { state: "nonconforming", failures: vf, by: "verifier" };
      }
      if (d.state === "nonconforming") { // unclog: advisory kinds from the reviewer/verifier never park a lane either
        const ds = splitAdvisory(d.failures, { enforce: enforcedKinds() });
        noteAdvisory(ds.advisory);
        if (!ds.block.length) d = { ...d, state: "conforms", failures: [] };
        else d = { ...d, failures: ds.block };
      }
      if (!recording()) return { ...d, by: d.by ?? "review" };
      // shadow: record what enforce would have done; block only on what the previous reviewer blocked on
      const would = d.state === "conforms" && !pre.length ? "conforms" : d.state.startsWith("review.") ? d.state : "nonconforming";
      const wouldFail = [...pre, ...(d.state === "conforms" ? [] : d.failures)];
      if (d.state.startsWith("review.")) return { ...d, by: "review", would, wouldFail, reviewState: d.state };
      const blocking = d.state === "nonconforming" ? blockingOf(d.failures, SHADOW_BLOCKS).block : [];
      return { state: blocking.length ? "nonconforming" : "conforms", by: d.by ?? "review", failures: blocking, would, wouldFail, reviewState: d.state };
    }
    const verifyReported = new Set();
    /**
     * #4270 verify.check_run: one `forgedock/verify` check run per pushed head, reporting the gates' last results (no gate
     * logic, never blocks). Off: no call, no event. A missing seam or a Checks API failure is an anomaly, never a lane failure.
     */
    async function reportVerify() {
      if (vcfg.checkRun !== true) return;
      let head = "";
      try { head = String(await git(["rev-parse", "HEAD"])).trim(); } catch { return; }
      if (!head) return;
      if (thinGated && thinProbedHead && head !== thinProbedHead) return; // #6769: the thin probes have not run at this head yet: thinGate reports it with the real result, never a stale step-time one
      const vkey = `${head}|${thinGated && thinVerify ? JSON.stringify(thinVerify) : ""}`; // a changed thin result at the same head is reported again
      if (verifyReported.has(vkey)) return;
      verifyReported.add(vkey);
      const r = verifyReport({ head, ...verifyFacts, ...(thinGated && thinVerify ? { thin: thinVerify } : {}), contract: effective, result });
      let posted = false, url = null, error = null;
      try {
        if (!io.createCheckRun) throw new Error("no Checks API seam");
        const c = await io.createCheckRun({ sha: head, name: VERIFY_CHECK_NAME, conclusion: r.conclusion, title: r.title, summary: r.summary, text: r.text });
        posted = true; url = c?.html_url ?? null;
      } catch (e) {
        error = String(e?.stderr || e?.message || e).split("\n")[0].slice(0, 200);
        T.anomalies.push(`${VERIFY_CHECK_NAME} check run not posted for ${head.slice(0, 12)}: ${error}`);
      }
      ev({ event: "VERIFY", head, conclusion: r.conclusion, gates: r.gates.map((g) => ({ id: g.id, ok: g.ok })), posted, url, ...(error ? { error } : {}) });
    }
    /** #4323: a validate command the host could not run ends needs-human env.tool_missing (recoverable), never a builder resume. */
    // #4334: a repro test the harness could not run on head (and nothing else) ends env.repro_unrunnable (recoverable)
    async function envNeedsHuman(failures) {
      if (failures.every((f) => f.code === OUTCOME_CODES.ENV_REPRO_UNRUNNABLE)) {
        T.anomalies.push("Environment error: the repro harness could not run the repro test on head");
        return await needsHuman(`Environment error (not a conformance failure): the repro harness could not run the repro test on head; no builder resume was spent and nothing merged:\n${failures.map((f) => `- ${f.code}: ${f.detail}`).join("\n")}\n\nEnvironment defect: run the repro command above on the host with the project's real dependencies (its lockfile or toolchain), then rerun.`, OUTCOME_CODES.ENV_REPRO_UNRUNNABLE);
      }
      if (failures.every((f) => f.code === ENV_VALIDATE_TIMEOUT)) { // #4906: the teardown below pushes the lane's commits, so CI and recovery still see them
        T.anomalies.push("Environment error: a validate command timed out on the engine's rerun (infra, exit 124)");
        return await needsHuman(`Environment error (not a conformance failure): a validate command timed out (exit 124) even after one longer retry, which is host load rather than a failed check; no builder resume was spent, the branch is pushed and nothing merged:\n${failures.map((f) => `- ${f.code}: ${f.detail}`).join("\n")}\n\nRecovery reruns the command narrowed to the changed files; CI decides the head.`, ENV_VALIDATE_TIMEOUT);
      }
      if (failures.every((f) => f.code === OUTCOME_CODES.CONTRACT_INVALID_COMMAND)) {
        T.anomalies.push("Contract defect: a frozen validate command is a runner CLI usage error");
        return await needsHuman(`Contract defect (not a conformance failure): a frozen validate command is rejected by its runner's CLI, so no builder resume was spent and nothing merged:\n${failures.map((f) => `- ${f.code}: ${f.detail}`).join("\n")}\n\nRecovery re-plans the command (vitest: --reporter=dot, not -q).`, OUTCOME_CODES.CONTRACT_INVALID_COMMAND);
      }
      if (failures.every((f) => /^docker(?: daemon)?$/i.test(f.tool ?? ""))) { // #6196: no Docker daemon/image where the validate ran; re-placed on the host, else deferred to CI
        T.anomalies.push("Environment error: a validate command needs Docker (no daemon or image in this sandbox)");
        T.decisions.push("FORGE:DECISION: the Docker-dependent validate is an environment gap of this sandbox; it is re-placed on the host, else deferred to CI");
        return await needsHuman(`Environment error (not a conformance failure): a validate command needs a Docker daemon or image this sandbox lacks, so it could not run; no builder resume was spent and nothing merged:\n${failures.map((f) => `- ${f.code}: ${f.detail}`).join("\n")}\n\nRecovery re-places the lane on a host with Docker; where that is off, the validate is deferred to CI (FORGE:DECISION).`, OUTCOME_CODES.ENV_CAPABILITY_DOCKER);
      }
      const tools = [...new Set(failures.filter((f) => f.tool).map((f) => f.tool))].join(", ");
      T.anomalies.push(`Environment error: validate command(s) could not run, the host is missing ${tools}`);
      return await needsHuman(`Environment error (not a conformance failure): the host is missing ${tools}, so validate command(s) could not run; no builder resume was spent and nothing merged:\n${failures.map((f) => `- ${f.code}: ${f.detail}`).join("\n")}\n\nInstall it on the host or run the check through the repo's own toolchain, then rerun.`, OUTCOME_CODES.ENV_TOOL_MISSING);
    }
    /** Shape the base-sync path expects: {unusable: state} when no usable review, {env: failures} for a missing host tool, else {fail, verdict, reason, failures}. */
    const doReview = async () => {
      if (thinGated && thinRecheck) return await thinRecheck(); // #6768: a thin lane's head is re-judged by its independent probes, never by a conformance review it never had
      const d = await gate();
      if (d.state === "environment") return { env: d.failures };
      if (d.state.startsWith("review.")) return { unusable: d.state, failures: d.failures };
      return { fail: d.state !== "conforms", verdict: d.state === "conforms" ? "CONFORMS" : "NONCONFORMING", reason: d.failures.map((f) => `${f.code}: ${f.detail}`).join("; "), failures: d.failures };
    };
    // #6276: a review FAIL whose every finding names file:line and a concrete defect (no product, spend or credential question)
    // resumes the SAME builder session once with those findings, then re-runs the gate and the review; a lane gets one such round.
    let reviewFixRounds = 0;
    async function reviewFailFix(rv, where, verifyAs = "merge") {
      if (!rv?.fail || reviewFixRounds >= 1 || !sessionId || !locatedFindings(rv.failures)) return rv;
      reviewFixRounds++;
      const before = await gitOut(["rev-parse", "HEAD"]);
      T.decisions.push(`Review FAIL ${where} with ${rv.failures.length} located finding(s): builder session resumed once with them as the fix brief (#6276)`);
      ev({ event: "REVIEW_FIX_ROUND", where, findings: rv.failures.length });
      const task = conformanceResumePrompt(rv.failures, vcfg.mode, lane);
      await notePitfall("review", failureLog(rv.failures)); await escalateOn("review");
      await phaseLedger.during("fix", () => builder(++attemptN, task, sessionId, false, fixResumeRestart(task), { mode: "resume", trigger: "review" }));
      await upsertStage("implementation");
      if ((await gitOut(["rev-parse", "HEAD"])) === before) { T.decisions.push("The review fix round made no commit; parking with the original findings"); return rv; }
      await gitPush(["push", "origin", branch]); // plain push of the fix commit: never force
      if (remoteVerify) { const v = await ciVerify(verifyAs); if (v.done) return { done: v.done }; }
      return await doReview();
    }
    let degradedReq = null;
    if (isSplit || thinGated) {
      // #4211: location-only change proved by refactor-verify; no conformance reviewer (the optional review is not spent)
      // #6768: a thin lane is gated by its independent probes (thin.mjs), not by the conformance review
      if (remoteVerify) { const v = await ciVerify("build"); if (v.done) return v.done; }
      T.review = isSplit ? "skipped (refactor-verify passed: location-only change)" : "skipped (thin lane: gated by independent probes)";
    } else {
      for (;;) {
        if (remoteVerify) { const v = await ciVerify("build"); if (v.done) return v.done; }
        const outcome = await gate();
        verdict = outcome;
        (firstRounds ??= []).push({ state: outcome.state, failures: (outcome.failures ?? []).map((f) => f?.code) });
        firstReview = firstReviewRecord({ rounds: firstRounds, firstReply, labels: iss?.labels, files });
        for (const f of [...(outcome.failures ?? []), ...(outcome.wouldFail ?? [])]) if (f?.code) failureClasses.add(f.code);
        if (adoptPr && !outcome.state.startsWith("review.") && !outcome.state.startsWith("already") && lastCoverage && lastCoverage.changed >= reviewShardFiles && lastCoverage.ratio < reviewMinCoverage) return await needsHuman(`Review coverage ${lastCoverage.reviewed}/${lastCoverage.changed} changed files is below ${reviewMinCoverage} on an adopted PR; nothing merged. Uncited: ${lastCoverage.uncited.slice(0, 20).join(", ")}`, OUTCOME_CODES.REVIEW_COVERAGE_LOW);
        if (outcome.state === "conforms") { await gatePassed("conformance"); firstRounds.length > 1 ? gateRec("conformance", "block", true) : gateRec("conformance", "pass"); break; } // #6208: a fix round that ended conforming means the block caught a real gap
        const explained = explainFailures(outcome.failures, effective); // #4265: name the unmet requirement, not only the code
        const list = explained.slice(0, 15).map((f) => `- ${f.code}: ${f.detail}`).join("\n");
        const visualNote = visualParkNote({ failures: outcome.failures, capture: pagesConfig?.capture, captureErrors: pageVisual?.errors, captureScope: captureScope?.note, remote: o.placement?.where === "remote", branch, viewports: designConfig?.viewports }); // #6995
        if (outcome.state === "environment") return await envNeedsHuman(outcome.failures);
        // #5371: a remote sandbox is a different environment from the host: its failed frozen validate is rerun once in a local recovery lane before it counts
        // #5732: so is a repro head failure whose output carries no assertion text (an env error of the sandbox, not a red test)
        if (o.placement?.where === "remote" && !recover && outcome.failures?.length && outcome.failures.every((f) => (f?.kind === "validate_failed" && isEnvValidateFailure(f.output)) || (f?.kind === "repro_red_green" && f.head === "FAILED" && f.assertion === false))) {
          const sandboxTail = outcome.failures.filter((f) => f?.kind === "validate_failed" && f.output).map((f) => `\nSandbox output tail (the host replay starts from this):${outputTail(f.output)}`).join(""); // #5730
          T.anomalies.push("Remote validate failure: rerun on the host in a local recovery lane before it is terminal");
          return await needsHuman(`A frozen validate command failed in the remote sandbox (exit non-zero on the engine's rerun). The sandbox is a different environment from the host, so no builder resume was spent; the branch is pushed and a local recovery lane reruns the frozen command on the host (pass: the change stands; fail: conformance.unimplemented):\n${list}${sandboxTail}`, ENV_VALIDATE_PLACEMENT);
        }
        const reproProdFail = outcome.state === "already-fixed" ? prodFailureSignal(trustedComments) : null; // #5734: a passing repro is no prod outcome
        if (reproProdFail) return await needsHuman(prodFailNote("already-fixed (repro passes on the base)", reproProdFail), OUTCOME_CODES.BUILDER_NO_EVIDENCE);
        if (outcome.state === "already-fixed") { // #5080: close as delivered, citing the base commit
          const sha = String(await git(["rev-parse", base]).catch(() => "")).trim().slice(0, 12) || base;
          const note = `Already fixed on the base: the repro test passes on \`${base}\` (${sha}) without this change, and the diff changes no source file. Closing as delivered.\n\n${list}`;
          T.decisions.push(`Already fixed on base ${sha} (repro BASE=RAN HEAD=RAN)`);
          if (!(await closeBlockers("completed", resumed?.pr ?? null)).length) await ghw(["issue", "close", String(issue), "-R", repo, "--reason", "completed", "--comment", note]);
          return await finish("invalid", `already fixed on base ${sha}`, { close: "already-fixed" });
        }
        if (outcome.state === "review.unparseable") return await needsHuman(`The conformance reviewer returned no parseable JSON twice; nothing merged.`, OUTCOME_CODES.REVIEW_NO_VERDICT);
        if (shadow && reviewIncomplete === "degraded" && !outcome.coverage && (outcome.state === "review.incomplete" || outcome.state === "review.inconsistent")) {
          degraded = { state: outcome.state, missing: outcome.missing ?? [] };
          T.decisions.push(`Review degraded (${outcome.state} after the targeted re-ask${degraded.missing.length ? `: ${degraded.missing.join(", ")}` : ""}); merging with label ${REVIEW_DEGRADED_LABEL} and a tracked follow-up`);
          break;
        }
        if (outcome.state === "review.incomplete") return await needsHuman(`The conformance review was incomplete twice (a review without complete rows cannot pass); nothing merged:\n${list}`, OUTCOME_CODES.REVIEW_INCOMPLETE);
        if (outcome.state === "review.inconsistent") return await needsHuman(`The conformance reviewer twice said NONCONFORMING without a failing row; nothing merged.`, OUTCOME_CODES.REVIEW_INCONSISTENT);
        // No-progress detection (not a budget): the same failing ids and failure kinds as the round before, with none of those requirements' files or tests changed
        if (resumes > 0 && lastRound && sessionId) {
          const changedNow = new Set([...String(await git(["diff", "--name-only", lastRound.head, "HEAD"]).catch(() => "")).split("\n"), ...String(await git(["diff", "--name-only", "HEAD"]).catch(() => "")).split("\n"), ...String(await git(["ls-files", "-o", "--exclude-standard"]).catch(() => "")).split("\n")].map((x) => x.trim()).filter(Boolean));
          const fr = futileRound({ prev: lastRound, failures: outcome.failures, contract: effective, changedFiles: [...changedNow] });
          if (fr.futile) {
            ev({ event: "CONFORMANCE_NO_PROGRESS", round: resumes, ids: fr.ids, kinds: fr.kinds, codes: [...new Set((outcome.failures ?? []).map((f) => f.code))] });
            T.decisions.push(`Conformance round ${resumes} made no progress: ${fr.reason}; parked instead of spending another round`);
            return await needsHuman(`The conformance fix round made no progress: ${fr.reason}. Another round would see the same input, so none was spent; nothing merged:\n${list}${visualNote}`, outcome.failures?.[0]?.code, { kind: "conformance_no_progress", requirements: fr.ids });
          }
        }
        let failKey = JSON.stringify((outcome.failures ?? []).map((f) => `${f.code}|${f.detail}`).sort()); // #5644: a round that leaves the failure set unchanged ends the rounds
        if (!sessionId || resumes >= (builderFixable(outcome.failures) ? reviewMaxResumes : 1) || failKey === lastFailKey) {
          // #6058: a requirement with no status row was skipped after the targeted resume, not failed: a distinct park (kind requirement_no_status)
          const skippedIds = [...new Set((outcome.failures ?? []).filter((f) => f?.kind === "requirement_no_status" && f.reqId).map((f) => f.reqId))];
          if (skippedIds.length) return await needsHuman(`The builder did not address ${skippedIds.join(", ")}: no status row in ${RESULT_FILE}${resumes ? ` after ${resumes === 1 ? "a targeted resume" : `${resumes} targeted resumes`} naming ${skippedIds.length === 1 ? "it" : "them"}` : " (no session to resume)"} (skipped, not a failing check); nothing merged:\n${list}`, outcome.failures?.[0]?.code, { kind: "requirement_no_status", requirements: skippedIds });
          return await needsHuman(`The change does not conform to the issue and its frozen contract after ${resumes ? (resumes === 1 ? "one builder resume" : `${resumes} builder resumes`) : "the build (no session to resume)"} (${outcome.by}); nothing merged:\n${list}${visualNote}`, outcome.failures?.[0]?.code);
        }
        lastFailKey = failKey;
        lastRound = { signature: roundSignature(outcome.failures), head: String(await git(["rev-parse", "HEAD"]).catch(() => "")).trim() };
        resumes++;
        T.decisions.push(`Not conforming (${outcome.by}${outcome.inconsistent ? ", reviewer verdict contradicted its rows" : ""}): ${[...new Set(outcome.failures.map((f) => f.code))].join(", ")} (${explained.slice(0, 5).map((f) => String(f.detail).slice(0, 160)).join("; ")}); builder resumed (round ${resumes} of ${reviewMaxResumes})`);
        // A failed validate may only mean the base moved on: fetch the lane so the resume can merge it (never rebase).
        if (outcome.failures.some((f) => f?.kind === "validate_failed")) { try { await io.git(["fetch", "origin", lane], { cwd: wt, env: laneGitEnv }); } catch { /* offline: the resume uses the local ref */ } }
        await fixRound("conformance", conformanceResumePrompt(outcome.failures, vcfg.mode, lane), outcome.failures, "conformance", failureLog(outcome.failures));
        await upsertStage("implementation"); // the published note follows the code after every resume
      }
      // Deferrals the reviewer accepted are filed now, before any PR: the batched follow-up must exist and be linked.
      const toFile = pendingTracking(effective, { title: iss.title, labels: iss.labels }); // #6495: outcome rows of an outcome-purpose issue are transferred to the epic, never filed to a rollup
      if (toFile.length) await track(toFile, "accepted by the conformance review");
      degradedReq = degraded ? { id: "REVIEW", quote: `conformance review ${degraded.state}: re-run the review`, disposition: "defer", class: "ops", why: `${REVIEW_DEGRADED_LABEL}: rows still missing for ${degraded.missing.join(", ") || "the verdict"}` } : null;
      if (degradedReq) await track([degradedReq], "the conformance review stayed incomplete");
      if (triggerSkipped) {
        T.decisions.push("Conformance reviewer skipped by review.trigger enforce: no trigger reason (risk path, package edge, hotspot, failed or ambiguous gate)");
        if (recording()) {
          shadowWould = verdict.would;
          ev({ event: "CONFORMANCE_SHADOW", would: verdict.would, failures: [] });
          await emit({ event: "CONFORMANCE_SHADOW", would: verdict.would, failures: [] });
        }
        T.review = [TRIGGER_SKIP, `${reviewN} reviewer run(s), ${resumes + 1} round(s)`];
        await post("FORGE:REVIEW", triggerSkipNote);
      } else if (recording()) {
        const wf = verdict.wouldFail ?? [];
        shadowWould = verdict.would;
        ev({ event: "CONFORMANCE_SHADOW", would: verdict.would, failures: wf.map((f) => f.code) });
        await emit({ event: "CONFORMANCE_SHADOW", would: verdict.would, failures: wf.map((f) => f.code) });
        T.review = [`shadow: would ${verdict.would === "conforms" ? "pass" : `block (${verdict.would})`}`, `${reviewN} reviewer run(s), ${resumes + 1} round(s)`];
        await post("FORGE:REVIEW", renderShadowReview({ adequacy, would: verdict.would, failures: wf, review: verdict.reviewState === "conforms" || verdict.reviewState === "nonconforming" ? review : null, contract: effective, degraded: degradedReq?.tracked ?? (degraded ? "untracked" : null) }) + verifierSection());
      } else {
        T.review = ["CONFORMS", `${reviewN} reviewer run(s), ${resumes + 1} round(s)`];
        await post("FORGE:REVIEW", renderReview(review, effective, adequacy) + verifierSection());
      }
    }
    ev({ event: "PHASE_COMMIT", phase: "review" });
    // #5240: a delivered change behind a rollout that is not live (shadow/off) is inert in production: say so, never claim the outcome
    const rcfg = readRollouts(wt);
    const modes = rcfg ? rolloutModes(rcfg, files, (f) => readFileSync(join(wt, f), "utf8")) : [];
    const inert = modes.filter((m) => !m.live);
    const liveBlocks = liveDeferralBlocks(effective, modes); // #5285
    // #6756: the declared check is a shell command from the issue body: parse it only for a trusted author (fail closed)
    const declAuthorTrusted = isTrustedActor({ association: await issueAssociation(ghc, repo, issue), type: iss.author?.is_bot ? "Bot" : "User", login: iss.author?.login });
    const rawDecl = parseOutcomeSection(iss.body);
    if (rawDecl && !declAuthorTrusted) T.decisions.push("Declared ## Outcome check ignored: the issue author is not a trusted actor (#6756)");
    const outcomeDecl = declAuthorTrusted ? rawDecl : null, outcomeDark = outcomeDecl ? darkMerge({ modes, diagnostics: diagnosticsOnly(files) }) : { dark: false }; // #6739
    const closing = closePlan(effective, { title: iss.title, labels: iss.labels, review, issueText, liveBlocks, outcomeCheck: outcomeDecl, dark: outcomeDark.dark, wouldBlock: Boolean(shadowWould) && shadowWould !== "conforms" });
    if (closing.held) T.decisions.push(`Issue kept open as partial (${closing.held === "would-block" ? "the enforced gate would block" : closing.held === "dark-merge" ? "the change is dark (flag off or under 100% rollout, or diagnostics only), so the declared outcome is not claimed" : closing.held === "outcome-purpose" ? "an acceptance/benchmark/outcome issue with a deferred outcome requirement" : "more than a third of the binding requirements are deferred"}); the PR uses Refs, not Closes (#6332, #6495)`);
    // #6497: code reading a flag/backend that production config defaults to disabled ships dead: the epic's post-deploy journey proves it live
    let pdEpic = null;
    const pdDeps = scanProdDisabled({ tracked: String(await git(["ls-files"]).catch(() => "")).split("\n").map((x) => x.trim()).filter(Boolean), changed: files.filter((f) => !/\.(?:test|spec)\.|(?:^|\/)(?:tests?|__tests__)\//.test(f)), read: (f) => readFileSync(join(wt, f), "utf8") });
    if (pdDeps.length) {
      try { pdEpic = await transferToEpic({ io: { gh: ghc }, repo, milestoneTitle: milestone, issue, reqs: disabledDepReqs(pdDeps) }); } catch (e) { T.anomalies.push(`production-disabled dependency transfer failed: ${String(e?.message ?? e).slice(0, 120)}`); }
      T.decisions.push(`Reads production-disabled ${pdDeps.map((d) => `${d.var} (${d.file}:${d.line})`).join(", ")}: ${pdEpic ? `post-deploy journey on epic #${pdEpic}, issue left open as partial (#6497)` : "no epic to hold open; prove it live after deploy (#6497)"}`);
      if (pdEpic) { try { await ghc(["issue", "edit", String(issue), "-R", repo, "--add-label", AWAITING_LABEL]); } catch { /* label may not exist */ } }
    }
    const closesIssue = !(closing.held || closing.checklist || closing.liveBlocked || closing.transferred || pdEpic); // #6332: only a PR that settles the issue auto-closes it
    if (closing.liveBlocked) T.decisions.push(`Default-on rollout with live acceptance deferred (${liveBlocks.map((b) => `${b.id} on ${b.flag}`).join(", ")}): issue left open as partial (#5285)`);
    if (inert.length) T.decisions.push(`Inert in production: the change touches rollout ${inert.map((m) => `${m.flag} (mode ${m.mode})`).join(", ")}; the issue's production outcome is not claimed (#5240)`);
    const xfer = closing.transfer ?? closing.open; // #5382: a liveBlocked plan carries its transferred rows apart from the live-blocked ones
    if (closing.transferred) { // #5339: unrun e2e/manual requirements go to the epic's acceptance; the issue records them transferred, not met
      let epicNo = null;
      try { epicNo = await transferToEpic({ io: { gh: ghc }, repo, milestoneTitle: milestone, issue, reqs: xfer }); } catch (e) { T.anomalies.push(`transfer to the epic failed: ${String(e?.message ?? e).slice(0, 120)}`); }
      for (const r of xfer) r.transferred = epicNo ?? false;
      if (closing.held === "outcome-purpose") { try { await ghc(["issue", "edit", String(issue), "-R", repo, "--add-label", AWAITING_LABEL]); } catch { /* label may not exist */ } } // #6495
      T.decisions.push(epicNo ? `Requirements ${xfer.map((r) => r.id).join(", ")} transferred to epic #${epicNo} (post-deploy journey): not met, issue left open as partial (#5339)` : `Requirements ${xfer.map((r) => r.id).join(", ")} need a real run and no epic exists to take them: issue left open as partial (#5339)`);
    }
    verifiedLane = !closing.transferred && !closing.liveBlocked && !closing.checklist;
    if (closing.checklist) T.decisions.push(`Unticked acceptance criteria unmet (${closing.open.map((r) => r.id).join(", ")}): issue left open as partial (#5240)`);
    if (closing.reason === "partial" && !closing.checklist && !closing.transferred && !closing.held) { // #4398: an investigation whose question is not answered carries it forward
      const untracked = closing.open.filter((r) => !r.tracked);
      if (untracked.length) {
        const carried = untracked.map((r) => ({ ...r, disposition: "defer", class: "ops", why: "investigation question not answered" })); // #5207: the batch aggregate
        await track(carried, "the investigation's question is not answered");
        for (const [i, r] of untracked.entries()) r.tracked = carried[i].tracked;
      }
      for (const t of closing.open.map((r) => r.tracked).filter(Boolean)) if (!closing.tracked.includes(t)) closing.tracked.push(t);
      T.decisions.push(`Investigation not answered (${closing.open.map((r) => r.id).join(", ")}): closing as partial, carried forward in ${closing.tracked.join(", ")}`);
    }
    if (degradedReq?.tracked && !closing.tracked.includes(degradedReq.tracked)) closing.tracked.push(degradedReq.tracked);

    phaseLedger.enter("ci_wait");
    // ---- 5. push + PR ----
    files = await changedFiles();
    await gitPush(["push", "-u", "origin", branch]);
    laneGuard(lane, "open a PR");
    const prOut = resumed?.pr ? `/pull/${resumed.pr}` : String(await ghw(["pr", "create", "-R", repo, "--base", stackedOn?.branch ?? lane, "--head", branch,
      "--title", `${iss.title} (#${issue})`, "--body", withLink(isSplit ? (o.refactorModule ?? (await import("./refactor.mjs"))).renderSplitPrBody({ issue, ...split })
        : renderPrBody({ issue, investigation: await readStage(STAGES[0]), contract: effective, implementation: await readStage(STAGES[1]), result, gitFiles: files, tracked: closing.tracked, visual: visualMarkdown(pageVisual, pagesConfig?.viewports), closes: closesIssue }))])).trim();
    const pr = Number(/\/pull\/(\d+)/.exec(prOut)?.[1] ?? /(\d+)\s*$/.exec(prOut)?.[1]);
    if (!Number.isInteger(pr)) return await needsHuman(`Could not parse the PR number from: ${prOut.slice(0, 200)}`);
    ev({ event: "PR_OPENED", pr });
    await emit({ event: "PR_OPENED", pr });
    if (!resumed?.pr && !adoptPr) { try { const old = await supersedeOlderPrs({ repo, io: { gh: ghw }, issue, newPr: pr }); if (old.length) T.decisions.push(`Superseded older open PR(s) ${old.map((n) => `#${n}`).join(", ")} (one live PR per issue)`); } catch { /* best effort: the orphan sweep closes it later */ } } // #5505
    if (resumed?.pr && closing.tracked.length) { // an existing PR still has to link the tracking issues visibly
      try { await ghw(["pr", "edit", String(pr), "-R", repo, "--body", withLink(renderPrBody({ issue, investigation: await readStage(STAGES[0]), contract: effective, implementation: await readStage(STAGES[1]), result, gitFiles: files, tracked: closing.tracked, visual: visualMarkdown(pageVisual, pagesConfig?.viewports), closes: closesIssue }))]); }
      catch (e) { e.deferCode = OUTCOME_CODES.FOLLOWUP_UNAVAILABLE; e.deferDetail = `could not link the tracking issues on PR #${pr}; nothing merged, rerun to retry`; throw e; }
    }
    if (degraded) {
      try { await ghw(["label", "create", REVIEW_DEGRADED_LABEL, "-R", repo, "--force", "--color", "FBCA04", "--description", "Merged with an incomplete conformance review. Managed by ForgeDock."]); } catch { /* exists, or no rights: the edit below says */ }
      try { await ghw(["pr", "edit", String(pr), "-R", repo, "--add-label", REVIEW_DEGRADED_LABEL]); }
      catch (e) { e.deferCode = OUTCOME_CODES.FOLLOWUP_UNAVAILABLE; e.deferDetail = `could not label PR #${pr} ${REVIEW_DEGRADED_LABEL}; nothing merged, rerun to retry`; throw e; }
    }
    T.pr = [`#${pr}`, resumed?.pr ? "existing" : "opened"];
    const prUrl = /https?:\/\/\S+/.exec(prOut)?.[0] ?? `https://github.com/${repo}/pull/${pr}`;
    let localHead = String(await git(["rev-parse", "HEAD"])).trim();
    await reportVerify();

    // ---- 6. merge policy: required (default) | all | none ----
    let policy = mergeWait, required = [];
    if (mergeWait === "required") {
      try { required = (await io.requiredChecks?.(lane)) ?? []; } catch { required = []; }
    }
    const policyText = mergeWait === "required" ? (required.length ? `required (${required.join(", ")})` : "required (no required checks: merged right after review)") : mergeWait;
    T.merge = [policyText, "waiting"];
    T.decisions.push(`merge_wait=${mergeWait}: ${policyText}`);

    // ---- #6109 CI by attestation: required checks this lane proved green on the base-synced tree are attested, the rest wait on real CI ----
    // Only with ci.mode local-attested AND ci.attest_required (the repo's opt-in), and never past a #6049 parity gap. The head must be the
    // prechecked head and contain the current base tip; a later base sync or a moved base revokes (the full required set waits on CI).
    const requiredAll = [...required], attested = new Set();
    const revokeAttest = (why) => { if (!attested.size) return; ev({ event: "CI_ATTEST_REVOKED", pr, why, contexts: [...attested] }); T.decisions.push(`CI attestation revoked (${why}): ${[...attested].join(", ")} wait on remote CI`); attested.clear(); required = [...requiredAll]; };
    const baseMovedPastHead = async () => { try { await git(["fetch", "origin", lane]); await git(["merge-base", "--is-ancestor", `origin/${lane}`, "HEAD"]); return false; } catch { return true; } };
    if (mergeWait === "required" && requiredAll.length && ciAttest.head) {
      const cfg = o.ciAttestConfig ?? attestConfigSync({ cwd: wt });
      const dec = attestationDecision({ mode: cfg.mode, optIn: cfg.optIn, required: requiredAll, rows: ciAttest.rows, gaps: ciAttest.gaps, parity: ciAttest.parity });
      if (dec.attest.length) {
        const why = attestStale({ checkedHead: ciAttest.head, head: localHead, baseContained: ciAttest.head === localHead ? !(await baseMovedPastHead()) : true });
        if (why) { ev({ event: "CI_ATTEST_SKIPPED", pr, why }); T.decisions.push(`CI attestation skipped (${why}): ${dec.attest.map((a) => a.context).join(", ")} wait on remote CI`); }
        else {
          let tree = ""; try { tree = String(await git(["rev-parse", "HEAD^{tree}"])).trim(); } catch { /* recorded without a tree */ }
          const r = await postAttestations({ gh: ghw, repo, head: localHead, items: dec.attest, lane, issue, tree });
          for (const a of r.posted) attested.add(a.context);
          required = requiredAll.filter((n) => !attested.has(n));
          ev({ event: "CI_ATTESTED", pr, head: localHead, attested: r.posted, failed: r.failed, fallback: dec.fallback });
          T.decisions.push(`CI by attestation: ${r.posted.map((a) => a.context).join(", ") || "none posted"} attested on ${localHead.slice(0, 12)}${required.length ? `; waiting on remote CI: ${required.join(", ")}` : ""}${r.failed.length ? `; status post failed: ${r.failed.map((f) => f.context).join(", ")}` : ""}`);
        }
      } else if (cfg.mode === "local-attested") { ev({ event: "CI_ATTEST_FALLBACK", pr, fallback: dec.fallback }); T.decisions.push(`CI attestation not used: ${dec.fallback.map((f) => `${f.context} (${f.reason})`).join("; ")}`); }
    }

    // ---- base-sync (#4100): merge the lane into the branch when the PR conflicts; merge only, never rebase or force-push ----
    // #4386: the bound counts syncs against one base head; a sync overtaken by a new base head made progress.
    let syncs = 0, sameBaseSyncs = 0, lastSyncBase = null, mergeRetries = 0;
    const MAX_SYNCS = 2;
    const gitOut = async (args) => { try { return String(await git(args)).trim(); } catch { return ""; } };
    /**
     * #6769: the merge-time probe gate. Null: the probes already ran on exactly this head (or are green now). {again: true}: the builder
     * fixed a red probe and the new head goes back through CI. Else a terminal result (thin.probe_red / thin.disputed / a base-red end).
     */
    thinGate = async () => {
      const head = String(await git(["rev-parse", "HEAD"]).catch(() => "")).trim();
      if (head && head === thinProbedHead) { ev({ event: "THIN_MERGE_GATE", head, reran: false, result: "unchanged" }); thinGateResult ??= "unchanged"; return null; }
      let ended = null;
      const g = await runThinGate({ ev, adjudicate: thinAdjudicate, persist: () => thinPersist?.(),
        recheck: async () => { const r = await thinRound(); if (r.done) { ended = r.done; return { probeFail: [], checkFail: [], passed: 0, results: {} }; } return r; },
        resume: (prompt) => phaseLedger.during("thin_probe", () => builder(++attemptN, sessionId ? prompt : `${thinBuildText}\n\n${prompt}`, sessionId, false, () => `${thinBuildText}\n\n${prompt}`, { mode: "resume", trigger: "thin_probe", noCeiling: true, noTurnBudget: true })),
        checkpoint: () => checkpoint("thin merge gate"), head: thinHead }, thinState, thinGateDet);
      if (ended) return ended;
      thinDisputes = Object.keys(thinState.disputeLog).length;
      ev({ event: "THIN_MERGE_GATE", head, reran: true, result: g.status, ...(g.stop ? { stop: g.stop } : {}), failing: g.failing ?? [] });
      thinGateResult = g.status;
      if (g.status === "green" && (thinState?.kept?.length ?? 0) === 0) { // #6784: a dispute ruled invalid at the merge gate emptied the kept set: no oracle remains and the lane never had a conformance review, so it must not merge thin-gated
        thinFallback = "no_oracle_after_disputes";
        ev({ event: "THIN_SKIPPED", fallback: "no_oracle_after_disputes", reasons: ["no_oracle_after_disputes"], at: "merge_gate", dropped_invalid: Object.keys(thinState?.rulings ?? {}).filter((id) => thinState.rulings[id] === "invalid") });
        T.decisions.push("FORGE:DECISION: THIN_NO_ORACLE_AFTER_DISPUTES: every kept probe was ruled invalid at the merge gate, so no independent oracle remains and the head never had a conformance review; nothing merged");
        await reportVerify();
        return await needsHuman("The thin lane's kept probes were all ruled invalid by the adjudicator at the merge gate: no independent oracle remains and the head has had no conformance review; nothing merged. A human (or a re-run on the current lane) must review it.", OUTCOME_CODES.THIN_DISPUTED);
      }
      if (g.status === "green") { T.decisions.push(`Thin merge gate: the head moved after the probes last ran (${head.slice(0, 12)}); the kept probes and declared checks ran again and pass`); await reportVerify(); return null; }
      if (g.status === "fixed") {
        await gitPush(["push", "origin", branch]); // plain push of the builder's fix commit: never force
        localHead = await gitOut(["rev-parse", "HEAD"]); revokeAttest("head moved by a thin merge-gate fix round");
        T.decisions.push(`Thin merge gate: a probe was red after the head moved; the same builder session fixed it (${localHead.slice(0, 12)}); CI runs again`);
        return { again: true };
      }
      await reportVerify();
      if (g.status === "no_ruling") return await needsHuman(`The thin lane's builder disputed ${g.unruled.join(", ")} at the merge gate and the adjudicator gave no parseable ruling; nothing merged.`, OUTCOME_CODES.THIN_DISPUTED);
      const list = [...(g.probeFail ?? []).map((m) => `- probe ${m.id}${m.checks ? `: ${m.checks}` : ""}`), ...(g.checkFail ?? []).map((c) => `- declared check \`${c.command}\` (exit ${c.rc})`)].join("\n");
      return await needsHuman(`The thin lane's independent probes are still red at the merge head ${head.slice(0, 12)} after the base moved (stopped: ${g.stop}); nothing merged:\n${list}`, OUTCOME_CODES.THIN_PROBE_RED);
    };
    /** CONFLICTING / DIRTY, or UNKNOWN after one short re-poll. Unreadable state counts as not conflicting. */
    const prConflicting = async () => {
      for (let i = 0; i < 2; i++) {
        let j;
        try { j = JSON.parse(String(await ghc(["pr", "view", String(pr), "-R", repo, "--json", "mergeable,mergeStateStatus"])) || "{}"); } catch { return false; }
        const m = String(j.mergeable ?? "").toUpperCase(), st = String(j.mergeStateStatus ?? "").toUpperCase();
        if (m === "CONFLICTING" || st === "DIRTY") return "conflict";
        if (m !== "UNKNOWN") return false;
        if (i === 0) await sleep(2000);
      }
      return "unknown";
    };
    /** #4507: true only when the PR reads MERGED; unreadable counts as not merged. */
    const prMerged = async () => {
      try { return String(JSON.parse(String(await ghc(["pr", "view", String(pr), "-R", repo, "--json", "state"])) || "{}").state ?? "").toUpperCase() === "MERGED"; } catch { return false; }
    };
    /** #4158: MERGEABLE but BLOCKED is a base branch policy block (ruleset / required checks pending), not a conflict. */
    const policyBlocked = async () => {
      let j;
      try { j = JSON.parse(String(await ghc(["pr", "view", String(pr), "-R", repo, "--json", "mergeable,mergeStateStatus"])) || "{}"); } catch { return false; }
      return String(j.mergeable ?? "").toUpperCase() === "MERGEABLE" && String(j.mergeStateStatus ?? "").toUpperCase() === "BLOCKED";
    };
    /** #4266: one mergeability read inside the CI wait: "conflict", "mergeable", or null (unknown / unreadable / other). */
    const waitMergeState = async () => {
      let j;
      try { j = JSON.parse(String(await ghc(["pr", "view", String(pr), "-R", repo, "--json", "mergeable,mergeStateStatus"])) || "{}"); } catch { return null; }
      const m = String(j.mergeable ?? "").toUpperCase(), st = String(j.mergeStateStatus ?? "").toUpperCase();
      return m === "CONFLICTING" || st === "DIRTY" ? "conflict" : m === "MERGEABLE" ? "mergeable" : null;
    };
    let blockStartedAt = null, blockPollIndex = 0;
    let holdSince = null; // #7029: when the forge:hold wait of the merge step began
    const conflictFiles = async () => (await gitOut(["diff", "--name-only", "--diff-filter=U"])).split("\n").map((x) => x.trim()).filter(Boolean);
    /** #5583 follow-up: the builder resolved a base-sync whose conflicts were all documentation files, and the lane's non-doc
     * diff against the new base equals its non-doc diff against the old fork point (so no code changed in the resolution). */
    const DOC_FILE_RE = /\.(md|mdx|markdown|rst|adoc|txt)$/i, DOC_EXCLUDES = ["md", "mdx", "markdown", "rst", "adoc", "txt"].map((e) => `:(exclude)*.${e}`);
    const docsOnlyConflict = async (conflicted, laneBefore) => {
      if (!conflicted.length || !conflicted.every((f) => DOC_FILE_RE.test(f))) return false;
      try {
        const fork = await gitOut(["merge-base", laneBefore, "HEAD^2"]);
        if (!/^[0-9a-f]{7,}$/.test(fork)) return false; // gitOut swallows errors as "": never treat that as "unchanged"
        const was = await gitOut(["diff", fork, laneBefore, "--", ".", ...DOC_EXCLUDES]);
        const now = await gitOut(["diff", "HEAD^2", "HEAD", "--", ".", ...DOC_EXCLUDES]);
        return was === now;
      } catch { return false; }
    };
    const unresolved = async () => (await conflictFiles()).length > 0 || (await gitOut(["grep", "-n", "-e", "^<<<<<<< ", "-e", "^>>>>>>> "])) !== ""
      || (await gitOut(["diff", "--check"])) !== "" || (await gitOut(["rev-parse", "-q", "--verify", "MERGE_HEAD"])) !== "";
    const syncRow = [];
    /** Returns null to continue with the merge flow, or a terminal result. */
    function baseSync(trigger, soft = false) { return phaseLedger.during("base_sync", () => baseSyncRaw(trigger, soft)); }
    async function baseSyncRaw(trigger, soft = false) {
      await renew();
      try { await git(["fetch", "origin", lane]); } catch { /* offline: use the local ref */ }
      const baseFull = await gitOut(["rev-parse", base]), baseSha = baseFull.slice(0, 12);
      if (baseFull !== lastSyncBase) { lastSyncBase = baseFull; sameBaseSyncs = 0; }
      if (sameBaseSyncs >= MAX_SYNCS) return await needsHuman(`PR #${pr} still conflicts with ${lane} after ${MAX_SYNCS} base-syncs against ${baseSha || base} (${trigger}).`, OUTCOME_CODES.BASE_CONFLICT);
      sameBaseSyncs++; syncs++;
      const before = await gitOut(["rev-parse", "HEAD"]);
      let clean = true, files = [];
      try { await git(["merge", "--no-edit", base]); } catch { clean = false; files = await conflictFiles(); }
      if (isSplit && !clean) { // #4211: no builder resolves a split's conflicts; a fresh run re-splits on the new base
        await gitOut(["merge", "--abort"]);
        return await needsHuman(`PR #${pr} (refactor:split) conflicts with ${lane} in ${files.join(", ") || "unknown files"}; a split is never resolved by an LLM. Close the PR and rerun on the new base.`, OUTCOME_CODES.BASE_CONFLICT);
      }
      let how, tests = "not required (clean merge)", rereview = "not required (conflict-free base merge)", detResolved = false;
      // #4386: conflicts only in sequence files (numbered, journal, snapshot, their index) resolve without a builder
      // #4588: union / JSON-map / generated files resolve first; only the files left go to the sequence resolver
      const bm = o.baseMerge, cr = !clean && io.conflictResolve && bm && Object.values(bm).some((v) => v?.length) ? await io.conflictResolve({ cwd: wt, files, cfg: bm }).catch(() => null) : null;
      let seqFiles = cr?.resolved?.length ? cr.remaining : files, crDone = false, docsOnlySync = false;
      if (cr?.resolved?.length && !seqFiles.length) { try { await git(["commit", "--no-edit"]); crDone = true; } catch { /* the builder finishes the merge */ } }
      if (cr?.note) T.decisions.push(`Base-sync ${syncs}: ${cr.note}`);
      const rs = !clean && !crDone && seqFiles.length && io.sequenceResolve ? ((await io.sequenceResolve({ cwd: wt, files: seqFiles }).catch((e) => ({ unsupported: String(e?.message ?? e) }))) ?? {}) : null;
      if (rs?.unsupported) T.decisions.push(`Base-sync ${syncs}: no deterministic resolution (${rs.unsupported})`);
      if (clean) {
        how = "clean merge of the base into the branch";
      } else if (crDone) {
        detResolved = true;
        T.decisions.push(`Base-sync ${syncs}: conflicts only in union / JSON-map / generated files (${files.join(", ")}); resolved by the engine (no builder)`);
        how = `deterministic: ${files.length} union / JSON-map / generated file(s) resolved`;
        tests = "not required (deterministic base-merge resolution)";
      } else if (rs?.ok) {
        detResolved = true;
        T.decisions.push(`Base-sync ${syncs}: conflicts only in sequence files (${files.join(", ")}); base side taken, lane files renumbered by the engine (no builder)`);
        how = `deterministic: base side taken for ${files.length} sequence file(s)`;
        tests = "not required (deterministic sequence resolution)";
      } else {
        T.decisions.push(`Base-sync ${syncs}: merging ${base} conflicts in ${files.join(", ") || "unknown files"}; builder resolves`);
        const prompt = `Merging ${base} into this branch conflicts in: ${files.join(", ") || "(see git status)"}. Resolve the conflicts preserving both this fix's intent and the base's changes, ${syncChecks(vcfg.mode)}, and commit the merge.${sequenceSyncNote(files)} Do not push.`;
        await builder(++attemptN, prompt, sessionId ?? null, false, undefined, { trigger: "recovery" }); // #4362: base-sync conflict
        if (await unresolved()) {
          await gitOut(["merge", "--abort"]);
          return await needsHuman(`Base-sync could not resolve the conflicts in ${files.join(", ")} (conflict markers or an unfinished merge remain).`, OUTCOME_CODES.BASE_CONFLICT);
        }
        how = `builder resolved ${files.length} conflicted file(s) and committed the merge`;
        const r2 = await readResult();
        tests = Array.isArray(r2?.tests) && r2.tests.length ? r2.tests.map((t) => (typeof t === "string" ? t : `${t.command}: ${t.result}`)).join("; ") : NR_TESTS;
        docsOnlySync = await docsOnlyConflict(files, before); // #5583 follow-up
        if (docsOnlySync) { T.decisions.push(`Base-sync ${syncs}: conflicts only in documentation (${files.join(", ")}) and the lane's code diff is unchanged; no re-review`); tests = "not required (documentation-only conflicts; lane code diff unchanged)"; }
      }
      const sq = await sequenceHandoff(`base-sync ${syncs}`, detResolved ? { laneRef: before } : {}); // #4322: a clean text merge can still bring a taken number
      if (sq?.done) return sq.done;
      if (sq?.renumbered) { how += sq.deterministic ? "; lane files renumbered deterministically" : "; builder renumbered sequence-numbered files"; }
      let pm = { fixed: false, ran: "" }, dupFixed = false;
      if ((await gitOut(["rev-parse", "HEAD"])) !== before) { // #4406: the merged tree, before the push
        pm = await postMergeGate(`base-sync ${syncs}`);
        if (pm.stuck?.length) return (await guardRed(pm.stuck)) ?? await needsHuman(`Guard command(s) still fail on the merged tree after ${base} was merged in (${pm.stuck.map((f) => f.command).join(", ")}); nothing merged.`, OUTCOME_CODES.CI_RED); // #5239
        if (pm.ran) tests = clean ? pm.ran : `${tests}; post-merge: ${pm.ran}`;
        if (pm.fixed) how += "; builder fixed post-merge check failures";
        dupFixed = await duplicateGate(`base-sync ${syncs}`);
        if (dupFixed) how += "; builder resolved duplicate exports";
        if (await i18nGate(`base-sync ${syncs}`)) how += "; builder translated English-copy keys";
      }
      const after = await gitOut(["rev-parse", "HEAD"]);
      if (soft && clean && after === before) { syncs--; sameBaseSyncs--; return null; } // UNKNOWN state and nothing to merge: not a conflict
      if (after !== before) await gitPush(["push", "origin", branch]); // plain push of a merge commit: never force
      let ciFixes = 0;
      if (isSplit && after !== before) { // #4211: the merged head must still be a pure move against the new base
        const rv = await (o.refactorModule ?? (await import("./refactor.mjs"))).reverifySplit({ wt, base, target: split.target, testCmd: split.testCmd, runTmp, git });
        if (!rv.ok) return await needsHuman(`refactor:split no longer verifies after merging ${base}: ${rv.reason}`, rv.code);
        rereview = "refactor-verify re-run against the new base: ok";
      }
      if (remoteVerify && after !== before) { const v = await ciVerify("base-sync"); if (v.done) return v.done; ciFixes = v.fixes; }
      const engineOnly = !ciFixes && !pm.fixed && !dupFixed && (clean || detResolved) && (!sq?.renumbered || sq.deterministic); // #4386: no builder touched the delta
      if (!isSplit && engineOnly && (detResolved || sq?.deterministic)) rereview = "not required (deterministic renumber + base merge)";
      else if (!isSplit && docsOnlySync && !ciFixes && !pm.fixed && !dupFixed && !sq?.renumbered) rereview = "not required (documentation-only conflicts; lane code diff unchanged)";
      else if (thinGated && after !== before) rereview = "deferred to the thin merge gate (#6769): the kept probes and declared checks run again at the merge head";
      else if (!isSplit && (!clean || sq?.renumbered || ciFixes || pm.fixed || dupFixed)) {
        let rv = await doReview();
        if (rv.done) return rv.done;
        if (rv.env) return await envNeedsHuman(rv.env);
        if (rv?.fail && locatedFindings(rv.failures) && sessionId && !reviewFixRounds) { // #6276: the same session fixes located findings, once
          rv = await reviewFailFix(rv, "after base-sync", "base-sync"); if (rv.done) return rv.done;
          if (await unresolved()) return await needsHuman("Base-sync re-review fix left conflict markers.", OUTCOME_CODES.BASE_CONFLICT);
          if (rv.env) return await envNeedsHuman(rv.env);
        } else if (rv?.fail && !(rv.failures ?? []).some(decisionFinding)) { // #6276: a product, spend or credential question is not a builder fix: it parks
          T.decisions.push(`Base-sync re-review FAIL: builder resumed with the reason`);
          await fixRound("review", conformanceResumePrompt(rv.failures, vcfg.mode), rv.failures, "review", failureLog(rv.failures));
          if (await unresolved()) return await needsHuman("Base-sync re-review fix left conflict markers.", OUTCOME_CODES.BASE_CONFLICT);
          if ((await gitOut(["rev-parse", "HEAD"])) !== after) await gitPush(["push", "origin", branch]);
          // #4527: the fix round's head is CI-verified before the retry review, as in the main loop
          if (remoteVerify) { const v = await ciVerify("base-sync"); if (v.done) return v.done; }
          rv = await doReview();
          if (rv.done) return rv.done;
          if (rv.env) return await envNeedsHuman(rv.env);
        }
        if (rv.unusable) return await needsHuman(`Reviewer returned no usable review after base-sync (${rv.unusable}).`, UNUSABLE_REVIEW_CODES[rv.unusable]);
        if (rv.fail) return await needsHuman(`Review FAIL after base-sync: ${rv.reason}`, OUTCOME_CODES.REVIEW_FAILED);
        await gatePassed("review");
        rereview = `${rv.verdict}: ${rv.reason || "no concrete failure"}`;
      }
      localHead = await gitOut(["rev-parse", "HEAD"]); revokeAttest("head moved by a sync or fix round");
      await reportVerify();
      syncRow.push(`${trigger}: ${clean ? "clean" : "conflicts"} (${baseSha})`);
      T.baseSync = [`${syncs} sync(s)`, syncRow.join("; ")];
      if ("implementation" in posted) { try { await upsertStage("implementation"); } catch { /* #6338: the refreshed file list is best effort */ } } // the note listed the pre-sync diff
      try { await post("FORGE:BASE_SYNC", `## Base Sync\n**Trigger:** ${trigger}\n**Base merged:** \`${base}\` at \`${baseSha}\`\n**Result:** ${clean ? "clean merge" : `conflicts in ${files.map((f) => `\`${f}\``).join(", ") || "unknown files"}`}\n**Resolution:** ${how}\n**Tests run:** ${tests}\n**Re-review:** ${rereview}\n**New head:** \`${localHead.slice(0, 12)}\``); } // #5898: the merge is done; a failed status comment is an anomaly, never an engine-error (as #5020 for FORGE:AMENDMENT)
      catch (e) { T.anomalies.push(`FORGE:BASE_SYNC comment not posted: ${String(e?.message ?? e).slice(0, 160)}`); }
      return null;
    }
    const NR_TESTS = "not reported";
    /**
     * #4240: a required check failed at merge (any verify mode). One CI fix round in the builder session with the failed
     * logs, shared with ciVerify's verify.max_rounds budget; the fixed head is re-reviewed and pushed, then the wait restarts.
     * Returns null to wait again, or a terminal result (rounds exhausted, no session, no new commit, review failure).
     */
    async function mergeFixRound(checks, ctx = null) { // ctx: a CI event (#5692) that started the round before its check completed
      // #4586: the failed runs are rerun once per head before a round is counted; the red check is waited out until the rerun reports (bounded).
      const rkey = `merge:${localHead}`, rerun = ciReruns.get(rkey);
      if (!rerun && !isSplit && !ctx) { // a still-running run cannot be rerun (#5692)
        const rr = await rerunFailedOnce({ io, v: { failedChecks: checks, failures: checks.map((c) => ({ job: c.name })) } });
        ciReruns.set(rkey, { rr, urls: new Map(checks.map((c) => [c.name, c.url ?? null])), waits: 0 });
        ev({ event: "CI_FLAKE_RERUN", trigger: "merge", head: localHead, runs: rr.runs, jobs: rr.jobs, result: rr.ok ? "rerun-started" : "rerun-failed", detail: rr.detail });
        if (rr.ok) { await sleep(20000); return null; }
      } else if (!ctx && rerun?.rr.ok && rerun.waits < 20 && checks.every((c) => (c.url ?? null) === rerun.urls.get(c.name))) {
        rerun.waits++; await sleep(20000); return null; // still the attempt that was rerun
      }
      const flakyNames = checks.filter((c) => vcfg.flaky?.includes(c.name)).map((c) => c.name);
      if (flakyNames.length) { T.anomalies.push(`Known-flaky required check(s) reported (verify.flaky): ${flakyNames.join(", ")}`); ev({ event: "CI_FLAKY_REPORTED", trigger: "merge", head: localHead, jobs: flakyNames }); }
      checks = checks.filter((c) => !flakyNames.includes(c.name));
      const jobs = checks.map((c) => c.name);
      if (!checks.length) return await needsHuman(`Required check(s) ${flakyNames.join(", ")} (verify.flaky) still failed on PR #${pr} after one rerun; a required check blocks the merge whatever verify.flaky says; nothing merged.`, OUTCOME_CODES.CI_RED);
      if (ciRounds >= vcfg.maxRounds || !sessionId) {
        return await needsHuman(`Required check(s) failed on PR #${pr}: ${jobs.join(", ")}${ciRounds ? ` (after ${ciRounds} CI fix round(s))` : ""}`, OUTCOME_CODES.CI_RED);
      }
      const failures = await collectFailedLogs(io, checks);
      if (ctx && failures.length) failures[0] = { ...failures[0], log: [eventLog(ctx), failures[0].log].filter(Boolean).join("\n") };
      ciRounds++;
      T.decisions.push(`Required check(s) failed on PR #${pr} (${jobs.join(", ")}); builder resumed with the failed logs (round ${ciRounds}/${vcfg.maxRounds})`);
      ev({ event: "CI_FIX_ROUND", trigger: "merge", round: ciRounds, jobs, pr });
      const before = await gitOut(["rev-parse", "HEAD"]);
      const priorRows = Array.isArray(result?.validation) ? result.validation : [];
      await fixRound("ci", ciFailurePrompt(failures, vcfg.mode), [], "merge_ci", failureLog(failures));
      await upsertStage("implementation");
      result = (await readResult()) ?? result;
      if ((await gitOut(["rev-parse", "HEAD"])) === before) {
        return await needsHuman(`Required check(s) failed on PR #${pr} (${jobs.join(", ")}) and the builder made no new commit for it; nothing merged.`, OUTCOME_CODES.CI_RED);
      }
      // #4708: the fix session may rewrite result.json without the validate rows recorded earlier: carry those forward (marked) onto disk, which gate() re-reads
      const have = new Set((Array.isArray(result?.validation) ? result.validation : []).map((x) => x?.id)), carried = priorRows.filter((x) => x?.id && !have.has(x.id));
      if (carried.length && io.fs.write) {
        result = { ...result, validation: [...(Array.isArray(result?.validation) ? result.validation : []), ...carried.map((x) => ({ ...x, carried: true }))] };
        try { await io.fs.write(`${wt}/${RESULT_FILE}`, `${JSON.stringify(result)}\n`); } catch { /* the gate reads what is on disk */ }
        T.decisions.push(`Validate result(s) ${carried.map((x) => x.id).join(", ")} carried forward across the CI fix round`);
      }
      // #4708: the fix head is CI-verified before its review, as in the base-sync retry (#4527), so validates left to CI are covered
      if (remoteVerify) { const v = await ciVerify("merge"); if (v.done) return v.done; }
      const rows = Array.isArray(result?.validation) ? result.validation : [], headNow = await gitOut(["rev-parse", "HEAD"]);
      let lost = (effective.validate ?? []).filter((v) => !rows.some((x) => x?.id === v.id) && !(remoteVerify && ciVerifiedHead === headNow)).map((v) => v.id);
      if (lost.length && io.runCommand) { // #5768: a validate with no row is run once by the engine on the fix head before the lane parks
        const ran = await rerunFailedValidatesRaw({ ...effective, validate: (effective.validate ?? []).filter((v) => lost.includes(v.id)) });
        const fresh = (effective.validate ?? []).filter((v) => ran?.[v.id]).map((v) => ({ id: v.id, command: v.command, exit: ran[v.id].rc, rerun: true }));
        if (fresh.length) {
          result = { ...result, validation: [...rows, ...fresh] };
          try { await io.fs.write(`${wt}/${RESULT_FILE}`, `${JSON.stringify(result)}\n`); } catch { /* the gate reads what is on disk */ }
          T.decisions.push(`Validate result(s) ${fresh.map((x) => x.id).join(", ")} missing after the CI fix round: the engine re-ran ${fresh.length > 1 ? "them" : "it"} on the fix head (exit ${fresh.map((x) => x.exit).join(", ")})`);
        }
        lost = lost.filter((id) => !ran?.[id]);
      }
      if (lost.length) T.anomalies.push(`Validate result(s) ${lost.join(", ")} missing after a CI fix round on PR #${pr}: recorded, the lane continues (CI is the judge; #6083)`);
      let rv = thinGated ? { fail: false, verdict: "CONFORMS", reason: "thin lane: the kept probes run again at the merge gate (#6769)" } : await doReview(); // never merge an unreviewed head; a thin lane's head is judged by thinGate
      if (!rv) return await needsHuman("Reviewer returned no parseable verdict after a CI fix round.", OUTCOME_CODES.REVIEW_NO_VERDICT);
      if (rv.done) return rv.done;
      if (rv.env) return await envNeedsHuman(rv.env);
      if (rv.fail) { rv = await reviewFailFix(rv, "after a CI fix round"); if (rv.done) return rv.done; if (rv.env) return await envNeedsHuman(rv.env); }
      if (rv.fail) return await needsHuman(`Review FAIL after a CI fix round: ${rv.reason}`, OUTCOME_CODES.REVIEW_FAILED);
      await gitPush(["push", "origin", branch]); // plain push of the fix commit: never force
      localHead = await gitOut(["rev-parse", "HEAD"]); revokeAttest("head moved by a sync or fix round");
      await reportVerify();
      return null;
    }
    /** After the merge (#4179): delete the lane branch on origin; finish() deletes it locally after the worktree is gone. */
    async function deleteMergedBranch() {
      const skip = (why) => { ev({ event: "BRANCH_DELETE_SKIPPED", branch, why }); T.decisions.push(`Lane branch kept: ${why}`); };
      if (protectedBranch(branch)) return skip("protected branch name");
      for (const side of ["--head", "--base"]) {
        let open;
        try { open = JSON.parse(String(await ghc(["pr", "list", "-R", repo, side, branch, "--state", "open", "--json", "number"])) || "[]"); } catch { return skip("open-PR check failed"); }
        if (open.length) return skip(`open PR #${open[0].number} uses it as ${side.slice(2)}`);
      }
      deleteLocalBranch = true;
      try { await io.git(["push", "origin", "--delete", branch], { cwd }); ev({ event: "BRANCH_DELETED", branch, where: "origin" }); }
      catch (e) {
        const error = String(e?.stderr ?? e?.message ?? e).slice(0, 300);
        if (/remote ref does not exist/i.test(error)) { ev({ event: "BRANCH_DELETED", branch, where: "origin", already: true }); return; } // #5437: a retry after the first delete landed
        ev({ event: "BRANCH_DELETE_FAILED", branch, where: "origin", error }); throw e; // the post-run queue retries it
      }
    }

    /**
     * forge#4165: one STRUCTURE_DELTA telemetry record per merged run, from scripts/structure-delta.sh (the only place the
     * delta is computed) plus one local `git diff --numstat` for growth and the contract's decision provenance. Local git
     * only: the single telemetry write is the run's one extra API call. Also feeds the trajectory's Structure table.
     */
    async function recordStructure(pr) {
      const d = (await structureOf()) ?? {};
      const numstat = String(await git(["diff", "--numstat", "--no-renames", `${base}...HEAD`]).catch(() => ""));
      const top_growth = numstat.split("\n").map((l) => l.split("\t")).filter((x) => x.length >= 3 && /^\d+$/.test(x[0]) && Number(x[0]) > 0 && !x[2].startsWith(`${LEAN_DIR}/`))
        .map(([a, , file]) => ({ file, lines: Number(a) })).sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file)).slice(0, 5);
      const pairs = Array.isArray(d.import_pairs) ? d.import_pairs : [], sum = (k) => pairs.reduce((n, x) => n + (Number(x?.[k]) || 0), 0);
      const edge = (e) => ({ from: e?.from, to: e?.to });
      const s = {
        deps_added: (d.package_edges_added ?? []).map((e) => ({ ...edge(e), kind: e?.kind, manifest: e?.manifest })),
        deps_removed: (d.package_edges_removed ?? []).map((e) => ({ ...edge(e), kind: e?.kind, manifest: e?.manifest })),
        new_edges: pairs.filter((x) => x?.files_added > 0).map((x) => ({ ...edge(x), file: Array.isArray(x.files) ? x.files[0] ?? null : null, files: x.files_added })),
        removed_edges: pairs.filter((x) => x?.files_removed > 0).map((x) => ({ ...edge(x), files: x.files_removed })),
        top_growth,
        decisions: (Array.isArray(effective?.decisions) ? effective.decisions : []).filter((k) => k?.id).map((k) => ({ id: k.id, source: k.source ?? null })).concat((effective?.preserve ?? []).filter((p) => /^H\d+$/.test(p?.id) && p.source === "guard").map((p) => ({ id: p.id, source: p.source }))),
      };
      T.structure = s;
      const rec = { event: "STRUCTURE_DELTA", phase: "merge", pr, ...(milestone ? { milestone } : {}), ...s,
        edges_added: s.deps_added.length, edges_removed: s.deps_removed.length, import_files_added: sum("files_added"), import_files_removed: sum("files_removed"),
        boundary_changed: Boolean(d.boundary_config_changed?.changed), boundary_loosened: Boolean(d.boundary_config_changed?.loosens) };
      ev(rec);
      postRun.add("structure-telemetry", () => emit(rec)); // #5437: the telemetry write leaves the critical path
    }

    /**
     * #4403 e2e merge gate (e2e.mjs): a lane touching e2e specs or with [type:e2e] criteria runs the repo's e2e (label or
     * dispatch) on the reviewed head before merge. Returns null to merge, {again} after a fix round, or {done}.
     */
    let e2eHead = null;
    const e2eRuns = [];
    async function e2eGate() {
      const cur = await changedFiles(), want = e2eWanted({ cfg: vcfg.e2e, files: cur, contract: effective });
      if (!want.run) { if (want.reason === NO_TRIGGER && want.specs.length) T.decisions.push(`e2e not run: ${want.specs.length} e2e spec(s) changed but ${NO_TRIGGER}`); e2eHead = localHead; return null; }
      const v = await runE2eGate({ io: { ...io, addPrLabel: (n, l) => ghw(["pr", "edit", String(n), "-R", repo, "--add-label", l]) }, pr, branch, head: localHead, cfg: vcfg.e2e, specs: want.specs,
        changedFiles: cur, ciMaxMinutes, now, sleep, random, exclude: e2eRuns, onPoll: async () => { await renew(); onProgress({ event: "phase_paused", phase: "merge", detail: `e2e pending on PR #${pr}` }); } });
      if (v.runId != null) e2eRuns.push(v.runId);
      const own = v.result === "fail" ? (vcfg.e2e.blocking === "all" ? v.failures : ownFailures(v.failures, want.specs)) : [];
      const rec = { event: "E2E_VERIFY", pr, head: localHead, reason: want.reason, result: v.result, specs: want.specs, failures: v.failures.map((f) => f.job), own: own.map((f) => f.job), blocking: vcfg.e2e.blocking };
      ev(rec); await emit({ ...rec, phase: "merge" });
      T.decisions.push(`e2e (${want.reason}): ${v.result} at ${localHead.slice(0, 12)}${v.detail ? ` (${v.detail})` : ""}`);
      if (v.result === "timeout") return { done: await finish("ci-pending", `PR #${pr} e2e still pending after ${ciMaxMinutes} min`, { pr }) };
      if (v.result === "unavailable") return { done: await needsHuman(`e2e verification unavailable on PR #${pr} (${v.detail}); nothing merged.`) };
      const ownReal = own.filter((f) => !vcfg.flaky?.includes(f.job));
      if (own.length > ownReal.length) { T.anomalies.push(`Known-flaky e2e failure(s) reported, not blocking (verify.flaky): ${own.filter((f) => !ownReal.includes(f)).map((f) => f.job).join(", ")}`); }
      if (ownReal.length) { const r = await mergeFixRound(ownReal.map((f) => ({ name: f.job, url: f.url }))); return r ? { done: r } : { again: true }; }
      if (v.result === "fail") T.anomalies.push(`Pre-existing e2e failure(s) reported, not blocking: ${v.failures.map((f) => f.job).join(", ")}`);
      e2eHead = localHead;
      return null;
    }

    // #5839: with the train on every lane kind but a split hands over at PR-ready (a split is never resolved by an LLM and is re-split on the new base, so it stays in-lane).
    // The merge-time work of e2e, sequence-file and close-record lanes travels as a persisted post-merge record the train replays.
    async function trainPlain() { return !isSplit && !thinGated; } // #6776: a thin-gated lane merges itself: the kept probes must pass at the merge head (thinGate), which a train handover would skip
    function postMergeRecord() {
      const pend = pendingRecord(), notes = [];
      const outcomeWait = Boolean(outcomeDecl) && closing.reason === "completed" && !pend.length; // #6739: the train closes the PR's part only
      const keepOpen = Boolean(closing.checklist || closing.liveBlocked || closing.transferred || pend.length || closing.held === "dark-merge" || outcomeWait);
      if (closing.held === "dark-merge") notes.push({ marker: "FORGE:TRACKED", body: `## Left open: partial\nMerged by PR #${pr}, but the merge is dark (flag off or under 100% rollout, or diagnostics only); recorded partial, the declared outcome is not claimed.` });
      if (pend.length) notes.push({ marker: "FORGE:FOLLOWUP_PENDING", body: renderPendingFollowups(pend, pr) });
      if (closing.checklist) notes.push({ marker: "FORGE:TRACKED", body: `## Left open: partial\nMerged by PR #${pr}, but these acceptance criteria are not met by it:\n${(closing.unticked ?? []).map((u) => `- [ ] ${u}`).join("\n")}${closing.tracked?.length ? `\n\nTracked in ${closing.tracked.join(", ")}.` : ""}` });
      if (closing.transferred) notes.push({ marker: "FORGE:TRACKED", body: `## Left open: transferred, not met\nMerged by PR #${pr}, but these end-to-end/manual requirements were not run in the lane:\n${(closing.transfer ?? closing.open ?? []).map((r) => `- ${r.id}`).join("\n")}` });
      if (closing.liveBlocked) notes.push({ marker: "FORGE:TRACKED", body: `## Left open: live acceptance deferred on a default-on change\nMerged by PR #${pr}, but these requirements still need live verification:\n${(closing.blocks ?? []).map((b) => `- ${b.id} (flag ${b.flag})`).join("\n")}` });
      const target = String(resumed?.base ?? lane ?? ""), closes = mergeCloses(target, defaults); // #6973: only a merge into a default branch closes
      if (!keepOpen && !closes) notes.push({ marker: AWAITING_RELEASE_MARKER, body: awaitingReleaseNote({ pr, target, head: localHead, tracked: closing.tracked ?? [], partial: closing.reason === "partial" }) });
      else if (!keepOpen && closing.tracked?.length) notes.push({ marker: "FORGE:TRACKED", body: `## Remaining work tracked\nClosed as completed by PR #${pr}. The contracted deferred and post-deploy requirements are tracked in ${closing.tracked.join(", ")}.` });
      return { keepOpen, notes, mergeCloses: closes, ...(!keepOpen && !closes ? { awaitingRelease: target } : {}), ...(outcomeWait ? { outcome: { decl: outcomeDecl, pr, authorTrusted: declAuthorTrusted } } : {}), ...(pend.length ? { pendingFollowups: pend } : {}), ...(seqLease ? { sequence: true } : {}) };
    }
    async function trainHandover(why, conflicting = false) {
      if (!conflicting && e2eHead !== localHead) { const g = await e2eGate(); if (g?.done) return g.done; if (g?.again) return { again: true }; } // the e2e gate runs at the head in the lane; its merge-time record is replayed by the train
      ev({ event: "PR_READY", pr, head: localHead, required, policy });
      T.merge = [policyText, `pr-ready: ${why}, merge handed to the train at ${localHead.slice(0, 12)}`];
      return await finish("pr-ready", `PR #${pr} reviewed at ${localHead.slice(0, 12)}; ${why}, merge handed to the merge train`, { pr, head: localHead, required, policy, lane: resumed?.base ?? lane, ...(milestone ? { milestone } : {}), postMerge: postMergeRecord(), laneSide: { syncs, baseConflicts: conflicting ? 1 : 0 } });
    }

    // ---- 7. (sync) wait per policy, (sync) merge at the reviewed head ----
    let lastStates = null; // the last required-check poll, reused by the DCO gate (#4651)
    // #5832: review passed and precheck green: this head is PR-ready (FORGE:STATE `prReady`, read by the orchestrator's stacked admission).
    try { if (finishing) throw new Error("finishing"); leaseState = { ...leaseState, prReady: { pr, branch, sha: localHead } }; await writeLease(leaseObj()); ev({ event: "PR_READY", pr, branch, sha: localHead }); } catch { /* best effort */ }
    const stackedState = stackedOn ?? validStackedOn(leaseState?.stackedOn);
    const depInfo = async () => { // #5833: the dependency's PRs from its branch -> {state: merged|closed|open, head}
      try {
        const l = JSON.parse(String(await ghc(["pr", "list", "-R", repo, "--head", stackedState.branch, "--state", "all", "--json", "number,state,headRefOid"])) || "[]");
        const open = l.find((x) => x?.state === "OPEN");
        if (open) return { state: "open", head: open.headRefOid ?? null }; // #5908: an open PR is the current dependency; a stale MERGED PR from a reused branch name must not satisfy it
        if (l.some((x) => x?.state === "MERGED")) return { state: "merged", head: null };
        return { state: l.length ? "closed" : "unknown", head: null };
      } catch { return { state: "unknown", head: null }; }
    };
    const depMerged = async () => (await depInfo()).state === "merged";
    const cascade = (kind, t1) => { cascadeLog.kinds.push(kind); cascadeLog.costUsd += Math.max(0, usage.cost_usd - t1.cost); cascadeLog.ms += now() - t1.at; ev({ event: "STACK_CASCADE", cascade: kind, pr, dependency: stackedState.dependency }); T.decisions.push(`Stacked lane cascade: ${kind} (dependency #${stackedState.dependency})`); };
    const dropStacked = async (why) => { // drop the stacked PR and branch; the rerun starts from the frozen contract
      try { await ghw(["pr", "close", String(pr), "-R", repo, "--comment", why]); } catch { /* best effort */ }
      try { await gitPush(["push", "origin", "--delete", branch]); } catch { /* best effort */ }
    };
    if (stackedState) { // wait for the dependency to merge, then move the PR onto the lane (merge.stacked_base never merges it before)
      const since = now();
      let curSha = stackedState.sha;
      for (;;) {
        const di = await depInfo(), t1 = { cost: usage.cost_usd, at: now() };
        if (di.state === "merged") break;
        if (di.state === "closed") { // ended unsatisfied: re-plan the dependent on the lane base
          cascade("replan", t1); await dropStacked(`stacked dependency #${stackedState.dependency} ended without merging; re-planning on ${lane}`);
          return await finish("deferred", `stacked dependency #${stackedState.dependency} ended unsatisfied; dependent re-planned on ${lane}`, { code: "stack.replan", pr, cascade: "replan" });
        }
        if (cascadeDecision({ depState: di.state, depHeadSha: di.head, stackedSha: curSha })) { // the dependency head moved: rebase and re-verify, or restart on a conflict
          try { await git(["fetch", "origin", stackedState.branch]); } catch { /* offline: use the local ref */ }
          let conflict = false;
          try { await git(["merge", "--no-commit", "--no-ff", base]); } catch { conflict = true; }
          try { await gitOut(["merge", "--abort"]); } catch { /* nothing to abort */ }
          const kind = cascadeDecision({ depState: "open", depHeadSha: di.head, stackedSha: curSha, rebaseConflict: conflict });
          if (kind === "restart") {
            cascade("restart", t1); await dropStacked(`rebase onto the moved head of #${stackedState.dependency} conflicts; restarting from the frozen contract`);
            return await finish("deferred", `stacked dependency #${stackedState.dependency} head moved and the rebase conflicts; restarting from the frozen contract`, { code: "stack.restart", pr, cascade: "restart" });
          }
          const r1 = await baseSync("stacked dependency head moved"); if (r1) return r1;
          let rv = await doReview(); // the review delta
          if (rv.done) return rv.done;
          if (rv.env) return await envNeedsHuman(rv.env);
          if (rv.fail) { rv = await reviewFailFix(rv, "after the stacked rebase"); if (rv.done) return rv.done; if (rv.env) return await envNeedsHuman(rv.env); }
          if (rv.unusable || rv.fail) return await needsHuman(`Review ${rv.fail ? "FAIL" : "unusable"} after rebasing onto the moved head of #${stackedState.dependency}: ${rv.reason ?? rv.unusable}`, rv.fail ? OUTCOME_CODES.REVIEW_FAILED : UNUSABLE_REVIEW_CODES[rv.unusable]);
          await gatePassed("review");
          curSha = di.head; localHead = await gitOut(["rev-parse", "HEAD"]); revokeAttest("head moved by a sync or fix round");
          leaseState = { ...leaseState, stackedOn: { ...stackedState, sha: curSha }, prReady: { pr, branch, sha: localHead } }; try { await writeLease(leaseObj()); } catch { /* best effort */ }
          cascade("reverify", t1); continue;
        }
        if (now() - since >= ciMaxMinutes * 60000) return await finish("ci-pending", `stacked PR #${pr} waited ${ciMaxMinutes} min for dependency #${stackedState.dependency} to merge; rerun resumes the PR`, { pr });
        onProgress({ event: "phase_paused", phase: "merge", detail: `merge.stacked_base: waiting for #${stackedState.dependency} to merge` });
        await sleep(30000);
        await renew();
      }
      const t2 = { cost: usage.cost_usd, at: now() };
      try { await ghw(["pr", "edit", String(pr), "-R", repo, "--base", lane]); ev({ event: "STACK_RETARGET", pr, from: stackedState.branch, to: lane }); }
      catch (e) { return await finish("deferred", `stacked PR #${pr}: retarget to ${lane} failed: ${String(e?.message ?? e).slice(0, 200)}`, { pr }); }
      base = `origin/${lane}`; // the PR now targets the lane: later syncs merge the lane, not the dependency branch
      try { await git(["fetch", "origin", lane]); stackInvalidation = { changedPaths: String(await git(["diff", "--name-only", curSha, `origin/${lane}`])).split("\n").map((x) => x.trim()).filter(Boolean) }; } catch { stackInvalidation = null; } // unknown diff: every check re-runs
      let r0; try { r0 = await baseSync("stacked PR moved onto the lane"); } finally { stackInvalidation = null; }
      cascade("rebase", t2); if (r0) return r0;
    }
    // A rerun on an existing PR goes through the same conflict check, so a conflicting PR from an earlier run recovers.
    for (;;) {
      const c0 = await prConflicting();
      if (c0 && mergeTrain === "on" && !isSplit && await trainPlain()) return await trainHandover(c0 === "conflict" ? "PR conflicts with the base, handed to the train as base.conflict" : "no lane base-sync", c0 === "conflict"); // #5839
      if (c0) { const r = await baseSync(c0 === "unknown" ? "PR mergeability unknown" : "PR is conflicting", c0 === "unknown"); if (r) return r; }
      if (mergeTrain === "on" && await trainPlain() && (policy === "none" || (policy === "required" && !required.length))) { const h = await trainHandover("no required checks"); if (h?.again) continue; return h; } // #5839
      if (policy === "none" || (policy === "required" && !required.length)) {
        // merge right after review
        T.merge = [policyText, "merged right after review"];
      } else {
        let startedAt = now();
        let pollIndex = 0, gateHead = null, conflicted = false, notStartedLogged = false;
        // #5692: step-granular CI awareness. An event only starts a fix round early; the merge gate below is still the check states.
        const watching = policy !== "all" && !isSplit && Boolean(io.ciEventsWait || io.runsForSha);
        let sig = null, sigHead = null;
        const never = new Promise(() => {});
        const onCiEvent = async (e) => {
          const cls = e.class ?? classifyCiFailure({ step: e.step, lines: e.lines, test: e.test }).class;
          if (cls === "infra" || cls === "flaky-suspect") return null; // left to the check poll and its rerun
          const d = cancelDecision({ ...e, class: cls }, o.ci ?? o.failFast);
          ev({ event: "CI_AWARE", pr, head: localHead, source: e.source ?? "router", job: e.job ?? null, step: e.step ?? null, class: cls, event_ts: e.ts ?? null, aware_ts: new Date(now()).toISOString() });
          if (d.action === "cancel" && e.run_id && io.cancelRun) {
            let ok = true; try { await io.cancelRun(e.run_id); } catch { ok = false; }
            ev({ event: "CI_FAIL_FAST", pr, run: e.run_id, class: cls, cancelled: ok, reason: d.reason });
          }
          return await mergeFixRound([{ name: e.job ?? e.step ?? "ci", url: e.run_id ? `https://github.com/${repo}/actions/runs/${e.run_id}` : null }], e);
        };
        for (;;) {
          await renew();
          let states = [];
          // a rollup of another head (the PR before a fix push lands) counts as pending, never as this head's result
          const current = (x) => !x.head || !localHead || String(x.head).startsWith(localHead) || localHead.startsWith(String(x.head));
          if (policy === "all") {
            // #4270: the lane's own report-only check never gates its own merge
            const w = await io.waitCiGreen(pr, repo, 0, ...(vcfg.checkRun === true ? [{ ignore: [VERIFY_CHECK_NAME] }] : [])).catch(() => ({ rc: 2, text: "" }));
            if (w.rc === 0) { gateHead = /CI_GATE_HEAD:\s*([0-9a-f]{7,40})/.exec(w.text ?? "")?.[1] ?? null; if (mergeTrain === "on" && await trainPlain()) { const h = await trainHandover("CI green"); if (h?.again) continue; return h; } break; }
            if (w.rc === 1) return await needsHuman(`Remote CI failed on PR #${pr}:\n${String(w.text).slice(-2000)}`, OUTCOME_CODES.CI_RED);
          } else {
            try { states = (await io.checkStates(pr)) ?? []; } catch { states = []; }
            lastStates = states;
            const check = (n) => states.find((x) => x.name === n && current(x));
            const st = (n) => check(n)?.state ?? "pending";
            const failed = required.filter((n) => st(n) === "failure");
            if (failed.length) {
              const r = await mergeFixRound(failed.map((n) => ({ name: n, url: check(n)?.url ?? null })));
              if (r) return r;
              startedAt = now(); pollIndex = 0; // the fixed head gets the full wait budget
              continue;
            }
            // #5836/#5839: with the merge train on, a green or pending PR leaves the slot; the train is the one merge queue per base
            if (mergeTrain === "on" && required.length && await trainPlain()) {
              const h = await trainHandover(required.every((n) => st(n) === "success") ? "required checks green" : "required checks pending"); if (h?.again) continue; return h;
            }
            if (required.every((n) => st(n) === "success")) break;
          }
          // #4266: a PR that turns conflicting gets no merge ref, so its pull_request workflows never start: base-sync now.
          const ms = await waitMergeState();
          if (ms === "conflict") { conflicted = true; break; }
          if (policy !== "all" && ms === "mergeable" && !notStartedLogged && now() - startedAt >= CI_NOT_STARTED_GRACE_MS
            && required.every((n) => !states.some((x) => x.name === n && current(x)))) {
            notStartedLogged = true;
            const minutes = Math.round((now() - startedAt) / 60000);
            ev({ event: "CI_NOT_STARTED", pr, checks: required, minutes });
            T.anomalies.push(`Required check(s) ${required.join(", ")} not started on PR #${pr} after ${minutes} min (missing workflow trigger?)`);
          }
          if (now() - startedAt >= ciMaxMinutes * 60000) {
            // Slow CI is never a needs-human: leave the PR open and resumable.
            ev({ event: "CI_PENDING_WAIT", state: "end", pr, result: "timeout" });
            T.anomalies.push("CI still pending at the wait budget");
            return await finish("ci-pending", `PR #${pr} still waiting on CI after ${ciMaxMinutes} min`, { pr });
          }
          onProgress({ event: "phase_paused", phase: "merge", detail: `CI pending on PR #${pr}` });
          if (!watching) { await sleep(ciPollDelayMs(pollIndex++, random)); continue; }
          if (sigHead !== localHead) { sig?.stop(); sig = ciSignal({ repo, sha: localHead, pr, io, sleep, now }); sigHead = localHead; }
          const evt = await Promise.race([sig.next().then((v) => v ?? never), sleep(ciPollDelayMs(pollIndex++, random)).then(() => null)]);
          if (evt) {
            const r = await onCiEvent(evt);
            if (r) { sig.stop(); return r; }
            startedAt = now(); pollIndex = 0; // a fix round (or none): the head gets the full wait budget
          }
        }
        sig?.stop();
        if (conflicted) {
          const r = await baseSync("PR became conflicting while waiting for CI"); if (r) return r;
          continue; // wait again on the synced head with a fresh budget
        }
        if (gateHead && !(localHead.startsWith(gateHead) || gateHead.startsWith(localHead))) {
          return await needsHuman(`CI passed for ${gateHead.slice(0, 12)} but the reviewed head is ${localHead.slice(0, 12)}; refusing to merge an unreviewed head.`, OUTCOME_CODES.MERGE_HEAD_MISMATCH);
        }
      }
      if (e2eHead !== localHead) { const g = await e2eGate(); if (g?.done) return g.done; if (g?.again) continue; }
      if (syncs > 0 && (await prConflicting()) === "conflict") continue; // the base moved again while waiting
      // #4386: late binding. A lane with numbered files holds the host sequence lease from here through the merge and
      // re-checks its numbers against the fetched lane; a taken number is renumbered by the engine and only CI is waited on.
      if (io.sequenceCheck && io.sequenceLease && !isSplit) {
        if (!seqLease) {
          const mine = (await io.sequenceSnapshot?.({ cwd: wt, base }).catch(() => null)) ?? [];
          if (mine.length) {
            seqLease = await io.sequenceLease.acquire({ repo, lane, dirs: [...new Set(mine.map((f) => dirname(f.path)))], issue, maxWaitS: ciMaxMinutes * 60 }).catch(() => null);
            if (seqLease) T.decisions.push(seqLease.timedOut ? `Sequence lease timed out after ${Math.round((seqLease.waitMs ?? 0) / 1000)}s (fail-open)` : `Sequence lease held (waited ${Math.round((seqLease.waitMs ?? 0) / 1000)}s)`);
          }
        }
        if (seqLease) {
          try { await git(["fetch", "origin", lane]); } catch { /* offline: use the local ref */ }
          const late = (await io.sequenceCheck({ cwd: wt, base, versioned: o.sequenceVersioned, extraBases: defaults.filter((d) => d && `origin/${d}` !== base).map((d) => `origin/${d}`) }).catch(() => null)) ?? [];
          if (late.length) {
            ev({ event: "SEQUENCE_LATE_BIND", pr, files: late.map((c) => c.lane) });
            const r = await baseSync("merge gate: sequence number taken"); if (r) return r;
            continue; // wait for the required checks of the renumbered head
          }
        }
      }
      // #4651: a failed DCO check blocks the merge even when it is not a required check on the lane branch (it would block the release PR)
      let dcoFailed = [];
      try { dcoFailed = ((lastStates ?? await io.checkStates?.(pr)) ?? []).filter((x) => /\bdco\b/i.test(String(x?.name ?? "")) && x.state === "failure" && (!x.head || !localHead || String(x.head).startsWith(localHead) || localHead.startsWith(String(x.head)))); } catch { dcoFailed = []; }
      gateRec("dco", dcoFailed.length ? "block" : "pass", dcoFailed.length ? true : null); // #6208: a failed DCO check is a real missing sign-off
      if (dcoFailed.length) return await needsHuman(`DCO check failed on PR #${pr} (${[...new Set(dcoFailed.map((x) => x.name))].join(", ")}); a commit lacks a sign-off or has a placeholder author, which would block the release. Nothing merged.`, OUTCOME_CODES.CI_DCO);
      // #5709: a merge into the integration branch restarts CI of an open release PR (head = this branch): hold until it ends
      let heldSince = null, holdPolicy = null;
      try { const { parsePolicy, POLICY_PATH } = await import("./release-config.mjs"); const d = defaults.find(Boolean); if (d) holdPolicy = parsePolicy(String(await git(["show", `origin/${d}:${POLICY_PATH}`]))).policy ?? null; } catch { holdPolicy = null; } // no policy file: default on
      for (;;) {
        const target = String(resumed?.base ?? lane ?? "");
        const hold = await releaseMergeHold({ gh: ghc, repo, branch: target, defaults, enabled: holdMergesDuringReleaseCi, policy: holdPolicy, pr, skipReleaseCi: (io.env ?? process.env).FORGE_RELEASE_FIX_LANE === "1", readActive: async () => { const { readActive } = await import("./release-ledger.mjs"); return readActive({ io: io.api ? io : ledgerIoFromGh(ghc), repo, credential: "driver" }); } }); // #5776: lanes have no io.api
        if (!hold.held) break;
        if (heldSince === null) { heldSince = now(); T.merge = [policyText, "merge.held_release"]; T.decisions.push(`merge.held_release: ${hold.reason}; PR #${pr} stays open and green`); ev({ event: "MERGE_HELD_RELEASE", pr, kind: hold.kind, releasePr: hold.pr ?? null }); }
        const frozen = hold.kind === "release-freeze"; // #6635: a freeze parks the lane, no timer lifts it; only the release PR merging or closing does
        if (!frozen && now() - heldSince >= ciMaxMinutes * 60000) return await finish("ci-pending", `PR #${pr} merge held ${ciMaxMinutes} min (${hold.reason}); rerun resumes the PR`, { pr });
        onProgress({ event: "phase_paused", phase: "merge", detail: frozen ? parkedText(parkedOf({ releaseFreeze: { pr: hold.pr } }), hold.pr) : `merge.held_release: ${hold.reason}`, ...(frozen ? { parked: parkedOf({ releaseFreeze: { pr: hold.pr } }), releasePr: hold.pr } : {}) });
        await sleep(30000);
        await renew();
      }
      { // #6525: a lane PR into staging does not merge while the repo's staging-red tracker is open (fail-open on a lookup error)
        let redSince = null, warned = false;
        for (;;) {
          const target = String(resumed?.base ?? lane ?? "");
          if (!branches?.stagingRedLabel || target !== (branches.staging || DEFAULT_STAGING_BRANCH)) break;
          let pv = {};
          try { pv = JSON.parse(String(await ghc(["pr", "view", String(pr), "-R", repo, "--json", "body,labels"])) || "{}"); } catch { pv = {}; }
          const red = await stagingRedHold({ gh: ghc, repo, label: branches.stagingRedLabel, prBody: pv.body ?? "", prLabels: pv.labels ?? [] });
          if (red.warning && !warned) { warned = true; T.decisions.push(`merge.staging_red: ${red.warning}`); onProgress({ event: "warning", detail: red.warning }); }
          if (!red.held) break;
          if (redSince === null) { redSince = now(); T.merge = [policyText, "merge.staging_red"]; T.decisions.push(`merge.staging_red: ${red.reason}; PR #${pr} stays open and green`); ev({ event: "MERGE_HELD_STAGING_RED", pr, tracker: red.number, url: red.url }); }
          if (now() - redSince >= ciMaxMinutes * 60000) return await finish("ci-pending", `PR #${pr} merge held ${ciMaxMinutes} min (${red.reason}); rerun resumes the PR`, { pr });
          onProgress({ event: "phase_paused", phase: "merge", detail: `merge.staging_red: ${red.reason}` });
          await sleep(30000);
          await renew();
        }
      }
      if (stackedState) { // #5832 engine guard merge.stacked_base: a stacked PR never merges while its base is not the lane or its dependency is unmerged
        let prBase = "";
        try { prBase = JSON.parse(String(await ghc(["pr", "view", String(pr), "-R", repo, "--json", "baseRefName"])) || "{}").baseRefName ?? ""; } catch { /* unknown base: refused below */ }
        const why = stackedBaseBlock({ prBase, lane, stackedBranch: stackedState.branch, dependencyMerged: await depMerged() });
        if (why) { T.merge = [policyText, "merge.stacked_base"]; T.decisions.push(`${why}; PR #${pr} not merged`); ev({ event: "MERGE_STACKED_BASE_REFUSED", pr, base: prBase, lane }); return await finish("deferred", `${why}; PR #${pr} stays open`, { pr, code: "merge.stacked_base" }); }
      }
      if (attested.size && await baseMovedPastHead()) { // #6109: a concurrent lane moved the base after the attestation: re-sync, re-verify on real CI
        const rs = await baseSync("base moved after the CI attestation"); if (rs) return rs;
        localHead = await gitOut(["rev-parse", "HEAD"]); revokeAttest("base moved after the attestation"); continue;
      }
      if (thinGated && thinGate) { // #6769: a thin lane never merges on stale or contested evidence: a head the probes did not run on is judged again first
        const tg = await thinGate(); if (tg?.again) continue; if (tg) return tg;
      }
      T.merge = [policyText, `merged at ${localHead.slice(0, 12)}`];
      laneGuard(resumed?.base ?? lane, "merge");
      await suspensionGuard("merge"); // #6008
      { // #6493 engine guard merge.acceptance: a milestone/* head never merges past a red or undeclared feature-acceptance journey
        const acc = await shipGuard({ io: { gh: ghc }, repo, pr, headRef: branch, pattern: branches?.featurePattern ?? undefined });
        if (!acc.ok) { T.merge = [policyText, "merge.acceptance"]; T.decisions.push(`merge.acceptance: ${acc.reasons.join("; ")}; PR #${pr} not merged`); return await finish("deferred", `feature acceptance blocked PR #${pr}: ${acc.reasons.join("; ")}`, { pr, code: "merge.acceptance" }); }
      }
      { // #7029: the last read before the merge, on every pass of this loop (so after a base sync too)
        let refusal;
        try { refusal = await retrying(() => mergeRefusal({ gh: ghc, repo, issue, pr }), { transient: GH_TRANSIENT_RE, attempts: 4, sleep: sleepFn, random }); } catch (e) {
          return await finish("deferred", `PR #${pr} not merged: its hold and source could not be read: ${String(e?.message ?? e).slice(0, 300)}`, { pr, code: OUTCOME_CODES.MERGE_TRANSIENT }, OUTCOME_CODES.MERGE_TRANSIENT);
        }
        if (refusal?.kind === "derived") {
          T.merge = [policyText, OUTCOME_CODES.MERGE_DERIVED_FROM_PR]; ev({ event: "MERGE_REFUSED_DERIVED", pr, reason: refusal.reason });
          return await needsHuman(`PR #${pr} is not merged automatically: ${refusal.reason}, so it may duplicate that pull request. Merge or close PR #${pr} by hand.`, OUTCOME_CODES.MERGE_DERIVED_FROM_PR, { pr });
        }
        if (refusal) {
          try { seqLease?.release(); } catch { /* fail-open */ } // other lanes must not wait on an operator hold
          seqLease = null;
          if (holdSince === null) { holdSince = now(); T.merge = [policyText, "merge.hold"]; T.decisions.push(`merge.hold: ${refusal.reason}; PR #${pr} stays open`); ev({ event: "MERGE_HELD_LABEL", pr, reason: refusal.reason }); }
          if (now() - holdSince >= ciMaxMinutes * 60000) return await finish("ci-pending", `PR #${pr} merge held ${ciMaxMinutes} min (${refusal.reason}); remove the label and rerun to resume the PR`, { pr });
          onProgress({ event: "phase_paused", phase: "merge", detail: `merge.hold: ${refusal.reason}` });
          await sleep(30000);
          await renew();
          continue; // the head, CI and base are judged again after a wait
        }
        holdSince = null;
      }
      try {
        phaseLedger.enter("merge");
        await ghc(["pr", "merge", String(pr), "-R", repo, "--merge", "--match-head-commit", localHead]);
        try { seqLease?.release(); } catch { /* fail-open */ }
        seqLease = null;
        break;
      } catch (e) {
        const msg = `${e?.stderr ?? ""}${e?.message ?? ""}`;
        if (await prMerged()) { // #4507: the merge went through despite the error
          T.decisions.push(`gh pr merge errored but PR #${pr} is MERGED: recorded merged (${msg.split("\n")[0].slice(0, 120)})`);
          try { seqLease?.release(); } catch { /* fail-open */ }
          seqLease = null;
          break;
        }
        if (MERGE_TRANSIENT_RE.test(msg) && !/not mergeable|merge conflict/i.test(msg)) {
          // "Base branch was modified", GraphQL and 5xx are transient: back off, then the loop top re-reads mergeable and the head.
          if (++mergeRetries > maxMergeRetries) return await finish("deferred", `gh pr merge kept failing transiently (${mergeRetries - 1} retries): ${msg.slice(0, 300)}`, { pr, code: OUTCOME_CODES.MERGE_TRANSIENT }, OUTCOME_CODES.MERGE_TRANSIENT);
          T.anomalies.push(`gh pr merge transient failure (retry ${mergeRetries}): ${msg.split("\n")[0].slice(0, 120)}`);
          await sleepFn(Math.min(60000, 1000 * 2 ** (mergeRetries - 1)) + Math.floor(random() * 250));
          continue;
        }
        if (await policyBlocked()) {
          // Policy block: wait and retry at the reviewed head; never base-sync, never base.conflict (#4158).
          if (blockStartedAt === null) {
            blockStartedAt = now();
            T.decisions.push("merge blocked by base branch policy (ruleset/required checks); waiting");
            T.anomalies.push(`gh pr merge blocked by base branch policy: ${msg.split("\n")[0].slice(0, 120)}`);
          }
          if (now() - blockStartedAt >= ciMaxMinutes * 60000) {
            T.merge = [policyText, "blocked by base branch policy"];
            return await finish("ci-pending", `PR #${pr} blocked by base branch policy after ${ciMaxMinutes} min (checks pending or ruleset requirement unmet)`, { pr });
          }
          onProgress({ event: "phase_paused", phase: "merge", detail: `PR #${pr} blocked by base branch policy` });
          await sleep(ciPollDelayMs(blockPollIndex++, random));
          await renew();
          continue;
        }
        if (!MERGE_CONFLICT_RE.test(msg)) throw e;
        const r = await baseSync("gh pr merge reported a conflict"); if (r) return r;
      }
    }
    try { await recordStructure(pr); } catch (e) { ev({ event: "STRUCTURE_DELTA_FAILED", error: String(e?.message ?? e).slice(0, 300) }); }
    postRun.add("branch-delete", deleteMergedBranch); // #5437: sets deleteLocalBranch before the teardown job
    let keepOpen = false;
    if (pendingRecord().length) { // #5141: the close step files what the lane could not track before the PR (idempotent by the marker)
      const left = pendingFollowups.filter((p) => !p.req.tracked);
      for (const why of new Set(left.map((p) => p.why))) {
        try { await track(left.filter((p) => p.why === why).map((p) => p.req), `${why}; filed after the merge`); } catch (e) { T.anomalies.push(`follow-up filing after the merge failed: ${String(e?.message ?? e).slice(0, 160)}`); }
      }
      for (const p of left) if (p.req.tracked && !closing.tracked.includes(p.req.tracked)) closing.tracked.push(p.req.tracked);
      const still = pendingRecord();
      if (still.length) {
        keepOpen = true; // release review #5155 (#5156): nothing re-files a pending item, so the issue stays open as the durable record
        T.decisions.push(`Follow-up still unfiled after the merge: ${still.map((x) => x.id).join(", ")}; issue left open (FORGE:FOLLOWUP_PENDING, FORGE:STATE pendingFollowups) until it is tracked`);
        try { await post("FORGE:FOLLOWUP_PENDING", renderPendingFollowups(still, pr)); } catch { /* FORGE:STATE and the lane result carry them too */ }
      }
    }
    const partial = closing.reason === "partial";
    const pendingKept = keepOpen; // a still-unfiled follow-up already kept it open
    const outcomeWait = Boolean(outcomeDecl) && closing.reason === "completed" && !keepOpen; // #6739: a declared outcome check closes the PR's part only
    if (outcomeWait) keepOpen = true;
    if (isClassSync(iss)) keepOpen = true; // #6681: a Herald-owned living issue is closed only by Herald
    if (closing.checklist || closing.liveBlocked || closing.transferred || closing.held) keepOpen = true; // #5339: a transferred e2e/manual requirement is not met; // #5240: an unmet acceptance checkbox is not closed as completed; #5285: nor a default-on change with live acceptance deferred
    if (closing.liveBlocked) { // #5285: post what blocks the close
      try { await post("FORGE:TRACKED", `## Left open: live acceptance deferred on a default-on change\nMerged by PR #${pr}, but the rollout is live and these requirements still need live verification:\n${closing.blocks.map((b) => `- ${b.id} (flag ${b.flag})`).join("\n")}\n\nKeep the flag default-off until they are verified, or verify them and close.${closing.tracked.length ? ` Tracked in ${closing.tracked.join(", ")}.` : ""}`); } catch { /* the trajectory decision records it too */ }
    }
    // #6973: a merge into a non-default branch (staging, develop, milestone/*) is not live: the issue stays open with workflow:merged; the live reconcile closes it
    const mergeTarget = String(resumed?.base ?? lane ?? "");
    const awaitingRelease = !keepOpen && !mergeCloses(mergeTarget, defaults);
    if (awaitingRelease) T.decisions.push(`Merged into ${mergeTarget} (not a default branch): issue left open with workflow:merged until the fix is live and verified (#6973)`);
    // #5152: a merged change is `completed` even when partial: the remainder is tracked (FORGE:TRACKED), not dropped
    if (!keepOpen && !(await closeBlockers("completed", pr)).length) await closeMergedIssue({ gh: ghw, repo, issue, label: false, close: !awaitingRelease, outcome: { git: io.git, def: lane, cwd } }); // #5505: not while another own PR is open
    if (outcomeWait && !(await closeBlockers("completed", pr)).length) await bindDeclared({ gh: ghw, repo, issue, decl: outcomeDecl, pr, authorTrusted: declAuthorTrusted }); // #6739: workflow:awaiting-outcome; sweepDue evaluates it
    if (closing.transferred) { // #5339: record what is transferred, not met
      try { await post("FORGE:TRACKED", `## Left open: transferred, not met\nMerged by PR #${pr}, but these end-to-end/manual requirements were not run in the lane:\n${(closing.transfer ?? closing.open).map((r) => `- ${r.id}: ${r.transferred ? `transferred to epic #${r.transferred} (post-deploy journey)` : "no epic to take it"}`).join("\n")}${closing.tracked.length ? `\n\nTracked in ${closing.tracked.join(", ")}.` : ""}`); } catch { /* the PR body carries them too */ }
    } else if (closing.liveBlocked) { /* #5285: posted above */ } else if (closing.checklist) { // #5240: partial: left open; the unticked criteria, tracked follow-ups and any inert rollout are the record
      try { await post("FORGE:TRACKED", `## Left open: partial\nMerged by PR #${pr}, but these acceptance criteria are not met by it:\n${closing.unticked.map((u) => `- [ ] ${u}`).join("\n")}${closing.tracked.length ? `\n\nTracked in ${closing.tracked.join(", ")}.` : ""}${inert.length ? `\n\nInert in production: the change takes effect only behind ${inert.map((m) => `\`${m.flag}\` (mode: ${m.mode})`).join(", ")}; the production outcome is not claimed.` : ""}`); } catch { /* the PR body and FORGE:STATE carry them */ }
    } else if (closing.held && !pendingKept) { // #6332: left open as partial; the unmet rows are the record
      try { await post("FORGE:TRACKED", `## Left open: partial\nMerged by PR #${pr}, but the issue stays open: ${closing.held === "would-block" ? "the conformance gate would have blocked this change" : closing.held === "dark-merge" ? "the merge is dark (flag off or under 100% rollout, or diagnostics only); recorded partial, the declared outcome is not claimed" : "more than a third of its binding requirements are deferred"}.\n${closing.open.map((r) => `- ${r.id}: ${String(r.quote ?? "").slice(0, 160)}`).join("\n")}${closing.tracked.length ? `\n\nTracked in ${closing.tracked.join(", ")}.` : ""}`); } catch { /* the PR body and FORGE:STATE carry them */ }
    } else if (keepOpen) { // #5159: the issue is not closed while a follow-up is pending, so the note must not say it is
      if (partial || closing.tracked.length) try { await post("FORGE:TRACKED", `## Left open: follow-up pending\nMerged by PR #${pr}; the issue stays open until the pending follow-up is filed (FORGE:FOLLOWUP_PENDING).${partial ? " The investigation's stated question is not answered in this change." : ""}${closing.tracked.length ? ` Already tracked in ${closing.tracked.join(", ")}.` : ""}`); } catch { /* the PR body links them too */ }
    } else if (awaitingRelease) { // #6973: never "Closed as completed": the note says where it merged and what closes it
      try { await post(AWAITING_RELEASE_MARKER, awaitingReleaseNote({ pr, target: mergeTarget, head: localHead, tracked: closing.tracked, partial })); } catch { /* the label and FORGE:STATE carry it */ }
    } else if (partial) {
      try { await post("FORGE:TRACKED", `## Closed as partial\nClosed as completed by PR #${pr}; the investigation's stated question is not answered in this change and is carried forward in ${closing.tracked.join(", ")}.`); } catch { /* the PR body links them too */ }
    } else if (closing.tracked.length) {
      try { await post("FORGE:TRACKED", `## Remaining work tracked\nClosed as completed by PR #${pr}. The contracted deferred and post-deploy requirements are tracked in ${closing.tracked.join(", ")}.`); } catch { /* the PR body links them too */ }
    }
    if (isSplit && split.rest) { // #4211: the rest of a large split is the next PR of the chain, planned already (no grouping call)
      const mod = o.refactorModule ?? (await import("./refactor.mjs"));
      const c = mod.renderChainIssue({ parent: issue, target: split.target, packageName: split.packageName, rest: split.rest, testCmd: mod.parseTestCmd(iss.body ?? "", []) });
      try {
        const out = String(await ghw(["issue", "create", "-R", repo, "--title", c.title, "--body", stampBody(c.body, "refactor-chain", { parent: issue }), ...c.labels.flatMap((l) => ["--label", l]), ...(milestone ? ["--milestone", milestone] : [])]));
        T.decisions.push(`refactor:split chain: ${Object.keys(split.rest).length} module(s) left, filed ${/\/issues\/(\d+)/.exec(out)?.[1] ? `#${/\/issues\/(\d+)/.exec(out)[1]}` : out.trim().slice(0, 120)}`);
      } catch (e) { T.anomalies.push(`refactor:split chain issue not filed (the maintenance scan re-files the hotspot): ${String(e?.message ?? e).slice(0, 200)}`); }
    }
    await label("merged");
    if (!keepOpen) { const f = await resolveFindingLabel({ io, issue, labels: iss.labels, reason: "merged" }); if (f.error) T.anomalies.push(`finding label not resolved: ${f.error}`); } // #5254
    try { // #4695/#4737: FORGE:DECISION records and supersession are persisted only after the merge
      const rec = await recordDecisions(pendingDecisions, { issue, repo, post });
      if (rec.length) T.decisions.push(`FORGE:DECISION: ${rec.map((d) => d.id).join(", ")}`);
      for (const d of rec.filter((x) => x.supersedes && x.consumers?.length)) { // #5338: a superseded interface reopens/notifies its consumers, or files one issue per named consumer
        const n = await notifyConsumers({ rec: d, pr, repo, gh: ghw });
        T.decisions.push(`Interface ${d.supersedes} superseded by ${d.id}: ${n.map((x) => `${x.consumer} ${x.action}${x.issue ? ` #${x.issue}` : ""}`).join(", ")}`);
      }
    } catch (e) { T.anomalies.push(`decision records not posted: ${String(e?.message ?? e).slice(0, 160)}`); }
    for (const sp of supersededIds(effective, guardSel, laneRemoved)) { // #4693: the reviewer accepted the supersedes amendment; tell the guarded issue
      try { await ghw(["issue", "comment", sp.guard.slice(1), "-R", repo, "--body", supersessionComment({ guard: sp.guard, pr, why: sp.why })]); ev({ event: "supersedes_accepted", guard: sp.guard, pr }); T.decisions.push(`Guard ${sp.guard} superseded: ${sp.why}`); } catch (e) { T.anomalies.push(`supersession of ${sp.guard} not posted: ${String(e?.message ?? e).slice(0, 160)}`); }
    }
    postRun.add("guard", async () => { try { const g = await (o.guardAfterMerge ?? guardAfterMerge)({ io: { ...io, git: (a, op) => io.git(a, { ...op, env: { ...laneGitEnv, ...op?.env } }) }, repo, issue, pr, cwd: wt, base }); if (g?.posted) T.decisions.push(`FORGE:GUARD posted: ${g.guard.tests.length} test file(s), ${g.guard.hunks.length} hunk(s)`); else if (g?.skipped) ev({ event: "GUARD_SKIPPED", reason: g.reason }); } catch { /* the guard is best effort */ } }); // #5437
    // forge#4161: the merge-time structure record and the milestone ride on the lane result for orchestrate's drift fold.
    await gatePassed("merge_ci", "ci_red"); // #4375: merged means the required checks are green after a CI fix round
    let mergedTo = null; // #4711: FORGE:STATE records the lane and merge commit, so a dependent's check needs no PR search
    if (lane) try { const sha = JSON.parse(String(await ghc(["pr", "view", String(pr), "-R", repo, "--json", "mergeCommit"])) || "{}").mergeCommit?.oid; if (typeof sha === "string" && sha) mergedTo = { lane, pr, sha }; } catch { /* the PR-ancestry rule still applies */ }
    return await finish("merged", `PR #${pr}`, { pr, ...(mergedTo ? { mergedTo } : {}), ...(partial ? { close: "partial" } : {}), ...(keepOpen ? { keptOpen: true } : {}), ...(awaitingRelease ? { awaitingRelease: mergeTarget } : {}), structure: T.structure ?? null, ...(milestone ? { milestone } : {}), ...(lane ? { lane } : {}) });
  } catch (e) {
    if (e?.deferUsageLimit) {
      const when = e.resetAt || (Number.isFinite(e.resetAtEpochMs) ? new Date(e.resetAtEpochMs).toISOString() : "unknown");
      return finish("deferred", `usage limit hit; resets at ${when}`, { code: OUTCOME_CODES.RATE_LIMITED, resetAt: when, resetAtEpochMs: Number.isFinite(e.resetAtEpochMs) ? e.resetAtEpochMs : null, backendId: laneBackendId(process.env, rotator) }, OUTCOME_CODES.RATE_LIMITED);
    }
    if (!e?.deferCode && isSpawnError(e) && String(e?.path ?? e?.spawnargs?.[0] ?? e?.message).match(/git/i)) repoMissing(e); // #5890: a raw spawn ENOENT/EACCES is never an untyped engine-error
    if (e?.deferCode) return finish("deferred", e.deferDetail ?? String(e.message), { code: e.deferCode, ...(e.retryInSeconds ? { retryInSeconds: e.retryInSeconds } : {}), ...(e.backendId ? { backendId: e.backendId } : {}), ...(e.cliResult != null ? { cliResult: e.cliResult } : {}), ...(typeof e.cliIsError === "boolean" ? { cliIsError: e.cliIsError } : {}), ...(e.account ? { account: e.account } : {}), ...quotaFacts(e) }, e.deferCode); // #5168: backendId keys the account hold; #5236 reset
    // #4505: a turn overrun is mechanical: a non-human end the batch recovers, needs-human only once a budget recovery failed too
    if (e?.laneCode === OUTCOME_CODES.BUDGET_EXCEEDED && !(recover?.final && recover.code === OUTCOME_CODES.BUDGET_EXCEEDED)) {
      return finish("budget-exceeded", e.message, { code: OUTCOME_CODES.BUDGET_EXCEEDED, branch, ...(recover ? { recovery: true } : {}) }, OUTCOME_CODES.BUDGET_EXCEEDED);
    }
    if (e?.issueCap) return await needsHuman(renderCapStop(e.issueCap, { blocker: lastBlocker, branch }), e.laneCode); // #7033
    if (e?.laneCode) return await needsHuman(e.message, e.laneCode);
    if (e?.code === "CLI_SPAWN_FAILED" || e?.spawnDeterministic === true) { // #4129: certain to fail again, so not engine-error (orchestrate would relaunch it)
      return await needsHuman(`The claude CLI could not be started (${e.spawnErrno ?? "spawn error"}); a rerun fails the same way: ${String(e.message).slice(0, 400)}`, OUTCOME_CODES.CLI_SPAWN_FAILED);
    }
    if (e?.pushRejected && /non-fast-forward|fetch first|\[rejected\]/i.test(String(e?.stderr ?? e?.message ?? e))) {
      // #4920: another live lane owns this branch (its lease, or its open PR): this lane is superseded, nothing for a human to do
      let owner = null;
      try { owner = await otherLaneOwner({ gh: (a) => ghc(a), repo, issue, branch, selfId: agentId, ownPr: Number(/#(\d+)/.exec(String(T.pr?.[0] ?? ""))?.[1]) || null }); } catch { /* fail-open */ }
      if (owner) return finish("deferred", `git push was rejected (non-fast-forward): ${owner.detail}; another lane owns ${branch}`, { code: OUTCOME_CODES.LEASE_HELD, branch }, OUTCOME_CODES.LEASE_HELD);
      // #5202: the lane's own history diverged from origin/<branch> (not reconcilable checkpoints): mechanical, never needs-human
      return finish("engine-error", `git push was rejected (non-fast-forward) and no other lane owns ${branch}: ${String(e?.stderr ?? e?.message ?? e).slice(0, 400)}`, { code: OUTCOME_CODES.ENGINE_PUSH_DIVERGED, branch }, OUTCOME_CODES.ENGINE_PUSH_DIVERGED);
    }
    if (e?.pushRejected && GH001_RE.test(String(e?.stderr ?? e?.message ?? e))) return finish("engine-error", `git push was rejected for an oversize file (GH001) and dropping it did not clear the push: ${String(e?.stderr ?? e?.message ?? e).slice(0, 400)}`, { code: OUTCOME_CODES.ENGINE_ERROR }, OUTCOME_CODES.ENGINE_ERROR); // #6924: mechanical, never needs-human
    if (e?.pushRejected) return await needsHuman(`git push was rejected (no retry): ${String(e?.stderr ?? e?.message ?? e).slice(0, 400)}`);
    if (e?.engineCode) return finish("engine-error", e?.message ?? String(e), { code: e.engineCode }, e.engineCode); // #4997
    return finish("engine-error", e?.message ?? String(e));
  }
}

export const runLean = runCore;

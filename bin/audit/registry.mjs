// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Who is an AI agent, who is an AI reviewer, and which labels mark self-generated or production work (forgedock audit).
 * Logins are compared lowercase with any "[bot]" suffix stripped: GraphQL reports bot actors without the suffix, REST with it.
 * Extend per repo with --agent-authors / --reviewers (comma lists). Identities checked against api.github.com on 2026-12-01.
 */
export const normLogin = (l) => String(l ?? "").toLowerCase().replace(/\[bot\]$/, "");

/** Accounts that author code changes (PRs) as an autonomous coding agent. */
export const AGENT_AUTHORS = Object.freeze([
  "copilot-swe-agent", "copilot", "devin-ai-integration", "claude", "cursor", "cursoragent", "openhands-agent", "openhands-ai",
  "google-labs-jules", "amazon-q-developer", "codegen-sh", "sweep-ai", "rapiercraft-forgedock", "rapiercraft-forge",
]);

/** Accounts that post automated code reviews on PRs. */
export const AI_REVIEWERS = Object.freeze([
  "coderabbitai", "copilot-pull-request-reviewer", "copilot", "gemini-code-assist", "sourcery-ai", "greptile-apps", "cubic-dev-ai",
  "ellipsis-dev", "qodo-code-review", "qodo-merge-pro", "bito-code-review", "cursor", "chatgpt-codex-connector", "claude",
  "devin-ai-integration", "amazon-q-developer", "rapiercraft-forgedock", "rapiercraft-forge",
]);

/** Pure review bots: an issue they author is review-derived. General agents are excluded: they also file requested work. */
export const REVIEW_ONLY = Object.freeze([
  "coderabbitai", "copilot-pull-request-reviewer", "gemini-code-assist", "sourcery-ai", "greptile-apps", "cubic-dev-ai",
  "ellipsis-dev", "qodo-code-review", "qodo-merge-pro", "bito-code-review", "chatgpt-codex-connector",
]);

/** Head-branch prefixes that agents use when the PR is authored under a human account. */
export const AGENT_BRANCH_RE = /^(copilot\/|codex\/|devin\/|cursor\/|claude\/|openhands[-/]|jules[-/]|feat\/issue-\d+-lean|fix\/issue-\d+-lean)/i;

/** Labels that mark an issue as filed by review or by the pipeline about its own output. */
export const SELF_LABEL_RE = /^(review[-_ ]?finding|staging[-_ ]?review|ai[-_ ]?review|code[-_ ]?review[-_ ]?finding|follow[-_ ]?up|deferred|tech[-_ ]?debt[-_ ]?from[-_ ]?review|audit[-_ ]?finding)$/i;

/** Labels that mark an issue as a production or operational signal (real-world feedback, not churn). */
export const PRODUCTION_LABEL_RE = /^(post[-_ ]?deploy|incident|production|prod|alert|monitoring|sentry|regression[-_ ]?prod|customer|support[-_ ]?ticket)$/i;

/** Labels that mark a bug report. */
export const BUG_LABEL_RE = /^(bug|type:\s*bug|kind\/bug|regression|defect)$/i;

/** A link from an issue body to a PR review or review comment: the issue was derived from a review. */
export const REVIEW_LINK_RE = /\/pull\/\d+(?:\/files)?#(?:discussion_r\d+|pullrequestreview-\d+|r\d+)/i;

/** Words that, near a #N citation, mean the cited change caused the problem. */
export const CAUSAL_RE = /\b(regress\w*|introduc\w*|broke|breaks|broken by|caused by|since #|after #|revert\w*|fallout)\b/i;

export function makeRegistry({ agentAuthors = [], reviewers = [] } = {}) {
  return {
    agents: new Set([...AGENT_AUTHORS, ...agentAuthors.map(normLogin)]),
    reviewers: new Set([...AI_REVIEWERS, ...reviewers.map(normLogin)]),
    reviewOnly: new Set([...REVIEW_ONLY, ...reviewers.map(normLogin)]),
  };
}

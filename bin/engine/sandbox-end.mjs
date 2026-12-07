// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6538: why a sandbox ended without a result. Pure: the pool agent feeds it the container's end facts, the dispatcher its log tail.
import { OUTCOME_CODES } from "./outcome-codes.mjs";

const ENOSPC = /no space left on device|ENOSPC|disk quota exceeded/i;
const SIGNAL_EXITS = new Set([129, 130, 131, 134, 137, 139, 141, 143]); // 128 + SIGHUP/INT/QUIT/ABRT/KILL/SEGV/PIPE/TERM

/**
 * @param {{exitCode?: number|null, oomKilled?: boolean, error?: string, tail?: string, gone?: boolean}} f
 * @returns {{code: string|null, reason: string, infra: boolean}} code null = not infrastructure (a clean or application exit): stays an engine-error
 */
export function classifySandboxEnd({ exitCode = null, oomKilled = false, error = "", tail = "", gone = false } = {}) {
  const n = Number.isInteger(exitCode) ? exitCode : null;
  if (oomKilled) return { code: OUTCOME_CODES.SANDBOX_OOM, reason: `container OOM-killed (exit code ${n ?? "unknown"})`, infra: true };
  if (ENOSPC.test(String(error)) || ENOSPC.test(String(tail))) return { code: OUTCOME_CODES.SANDBOX_DISK_FULL, reason: `host or container disk full (exit code ${n ?? "unknown"})`, infra: true };
  if (gone) return { code: OUTCOME_CODES.SANDBOX_AGENT_RESTART, reason: "container missing on its pool agent (agent restart or container removed)", infra: true };
  if (n !== null && SIGNAL_EXITS.has(n)) return { code: OUTCOME_CODES.SANDBOX_KILLED, reason: `container killed by signal ${n - 128} (exit code ${n})`, infra: true };
  return { code: null, reason: `exit code ${n ?? "unknown"}`, infra: false };
}

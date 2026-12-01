#!/usr/bin/env bash
# analytics-spec-fallback.test.sh — /analytics probes MCP sources, falls back to REST, never omits silently (#6295).
# SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
# SPDX-License-Identifier: AGPL-3.0-or-later
set -uo pipefail
SPEC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/commands/analytics.md"
FAILN=0
need() { grep -qE -- "$2" "$SPEC" || { FAILN=$((FAILN+1)); echo "FAIL: $1"; }; }
need "Clarity REST export endpoint documented" 'clarity\.ms/export-data/api/v1/project-live-insights'
need "Clarity REST credentials read from the project credential source" 'clarity\.api_token|clarity\]\[.api_token'
need "Clarity quota cap of 3 calls per run" 'at most 3 Clarity (REST )?calls'
need "report prints Clarity: UNAVAILABLE (reason)" 'Clarity: UNAVAILABLE \('
need "data completeness counts unavailable sources" 'Data completeness'
need "probe-then-fallback rule for MCP sources" 'Source availability'
need "Sources line carries UNAVAILABLE (reason)" 'Clarity ✓/✗/UNAVAILABLE \(reason\)'
need "Tracking table carries UNAVAILABLE (reason)" 'Clarity \| ✓/⚠/✗ \| UNAVAILABLE \(reason\)'
grep -qE 'Bearer [A-Za-z0-9._-]{30,}' "$SPEC" && { FAILN=$((FAILN+1)); echo "FAIL: hardcoded token"; }
[ "$FAILN" -eq 0 ] && echo "ok" || exit 1

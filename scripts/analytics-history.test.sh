#!/usr/bin/env bash
# analytics-history.test.sh — deterministic /analytics ledger script (#6263).
# SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
# SPDX-License-Identifier: AGPL-3.0-or-later
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
S="$ROOT/scripts/analytics-history.py"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
FAILN=0
ok()  { [ "$2" = "$3" ] || { FAILN=$((FAILN+1)); echo "FAIL: $1 (got '$2', want '$3')"; }; }
has() { printf '%s' "$2" | grep -q -- "$3" || { FAILN=$((FAILN+1)); echo "FAIL: $1 (missing '$3')"; }; }
hasnt() { printf '%s' "$2" | grep -q -- "$3" && { FAILN=$((FAILN+1)); echo "FAIL: $1 (unexpected '$3')"; }; return 0; }

# R1: path unset, or missing with siblings, refuses (rc 3); missing alone is a first audit
python3 "$S" load "" >/dev/null 2>&1; ok "unset path refused" "$?" 3
mkdir "$T/a" "$T/b"
python3 "$S" load "$T/a/hist.yaml" > "$T/o" 2>/dev/null; ok "lone missing file = first audit rc" "$?" 0
has "first_audit true" "$(cat "$T/o")" '"first_audit": true'
echo "[]" > "$T/b/hist.yaml.bak"
python3 "$S" load "$T/b/hist.yaml" >/dev/null 2>&1; ok "missing with backup sibling refused" "$?" 3
echo "[]" > "$T/b/analytics-history-old.yaml"
python3 "$S" load "$T/b/other.yaml" >/dev/null 2>&1; ok "missing with *history* sibling refused" "$?" 3
echo "{: bad" > "$T/c.yaml"
python3 "$S" load "$T/c.yaml" >/dev/null 2>&1; ok "corrupt file refused" "$?" 3

# R2/R3: append validates, grading verdicts, unverified legacy entry
H="$T/h.yaml"
cat > "$T/bad.json" <<'J'
{"date":"2026-01-01","metrics":{},"issues_created":[{"number":1,"title":"x"}]}
J
python3 "$S" append "$H" "$T/bad.json" >/dev/null 2>&1; ok "append rejects entry without target fields" "$?" 2
cat > "$T/snap.json" <<'J'
{"date":"2026-01-01","metrics":{"m_a":100},
 "issues_created":[
  {"number":1,"title":"fix a","target_metric":"m_a","value_at_filing":100,"check_after":"2026-02-01"},
  {"number":2,"title":"fix b","target_metric":"m_b","value_at_filing":50,"check_after":"2026-02-01","better":"up"},
  {"number":3,"title":"fix c","target_metric":"m_c","value_at_filing":10,"check_after":"2026-02-01"},
  {"number":4,"title":"later","target_metric":"m_a","value_at_filing":10,"check_after":"2099-01-01"}],
 "falsified_levers":[{"lever":"title-rewrite","match":["title/meta","ctr rewrite"],"evidence":"https://example.test/1"}],
 "metric_definitions":{"visitors":"excludes bots"}}
J
python3 "$S" append "$H" "$T/snap.json" >/dev/null 2>&1; ok "append valid snapshot" "$?" 0
python3 - "$H" <<'P'
import yaml,sys
h=yaml.safe_load(open(sys.argv[1]))
h["audits"].append({"date":"2025-12-01","issues_created":[{"number":9,"title":"legacy","priority":"P1","category":"seo"}]})
yaml.dump(h,open(sys.argv[1],"w"))
P
echo '{"m_a":70,"m_b":80,"m_c":10}' > "$T/m.json"
G="$(python3 "$S" grade "$H" "$T/m.json" --today 2026-03-01 | tr -d ' \n')"
has "improved verdict" "$G" '"issue":1,[^}]*"verdict":"improved"'
has "better=up improved" "$G" '"issue":2,[^}]*"verdict":"improved"'
has "unchanged verdict" "$G" '"issue":3,[^}]*"verdict":"unchanged"'
has "future check pending" "$G" '"issue":4,[^}]*"verdict":"pending"'
has "legacy entry unverified" "$G" '"issue":9,[^}]*"verdict":"unverified"[^}]*"delivered":false'
echo '{"m_a":200}' > "$T/m2.json"
G="$(python3 "$S" grade "$H" "$T/m2.json" --today 2026-03-01 | tr -d ' \n')"
has "worsened verdict" "$G" '"issue":1,[^}]*"verdict":"worsened"'
has "metric missing is unverified" "$G" '"issue":3,[^}]*"verdict":"unverified"'

# R4: falsified lever matches, and a non-matching candidate passes
has "lever dropped" "$(python3 "$S" falsified "$H" 'Rewrite Title/Meta for /pricing')" '"drop": true'
has "evidence returned" "$(python3 "$S" falsified "$H" 'CTR rewrite on docs')" 'example.test/1'
has "unrelated kept" "$(python3 "$S" falsified "$H" 'Fix 5xx on checkout')" '"drop": false'

# R5: definition change flagged, not trended; new metric listed
echo '{"visitors":"includes bots","sessions":"all"}' > "$T/d.json"
D="$(python3 "$S" definitions "$H" "$T/d.json")"
has "definition change flagged" "$D" '"metric": "visitors"'
has "new metric listed" "$D" '"new": \["sessions"\]'
echo '{"visitors":"excludes bots"}' > "$T/d2.json"
has "same definition clean" "$(python3 "$S" definitions "$H" "$T/d2.json")" '"changed": \[\]'

# R6: closed-in-30d issues are included alongside open ones (gh stubbed on PATH)
mkdir "$T/bin"
cat > "$T/bin/gh" <<'G'
#!/usr/bin/env bash
case "$*" in
  *"--state open"*) echo '[{"number":5,"title":"open one","state":"OPEN"}]' ;;
  *"--state closed"*) echo "$*" | grep -q 'closed:>=' || exit 1; echo '[{"number":6,"title":"closed one","state":"CLOSED"}]' ;;
esac
G
chmod +x "$T/bin/gh"
R="$(PATH="$T/bin:$PATH" python3 "$S" recent-issues o/r --days 30)"
has "open issue listed" "$R" '"number": 5'
has "closed-recent issue listed" "$R" '"state": "closed"'

# legacy bare-list history still loads
printf -- '- date: "2025-01-01"\n  metrics: {}\n' > "$T/legacy.yaml"
has "legacy list loads" "$(python3 "$S" load "$T/legacy.yaml")" '2025-01-01'

# spec wiring and no product-specific text
SPEC="$ROOT/commands/analytics.md"
for k in 'analytics-history.py"' '$AH load' '$AH grade' '$AH falsified' '$AH definitions' '$AH recent-issues' '$AH append'; do
  grep -q -- "$k" "$SPEC" || { FAILN=$((FAILN+1)); echo "FAIL: spec lacks '$k'"; }
done
grep -qi 'alterlab' "$SPEC" "$S" && { FAILN=$((FAILN+1)); echo "FAIL: product-specific text"; }
[ "$FAILN" -eq 0 ] && echo "ok" || exit 1

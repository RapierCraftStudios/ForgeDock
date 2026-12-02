---
description: Pipeline-wide situational awareness — groups open issues by workflow state, shows active PRs, flags stale items, and reports milestone progress
argument-hint: "[--repo <owner/repo> | --stale-days <N>]"
install: extras
---

# /pipeline-status — Pipeline Status

**Input**: $ARGUMENTS (optional: `--repo <owner/repo>`, `--stale-days <N>`)

Read-only snapshot of the ForgeDock pipeline. Shows open issues grouped by workflow label, active PRs with age, stale items, and milestone progress.

**This command is fully read-only.** It makes no label changes, posts no comments, and creates no issues.

**NEVER use plan mode (EnterPlanMode)** — it breaks execution context.

---

## Config Resolution

```bash
CONFIG_FILE="${FORGE_CONFIG:-forge.yaml}"
GH_REPO=$(yq '.project.owner + "/" + .project.repo' "$CONFIG_FILE")
GH_FLAG="-R $GH_REPO"
STAGING_BRANCH=$(yq '.branches.staging' "$CONFIG_FILE")

# Optional: --repo flag overrides the default repo
if echo "$ARGUMENTS" | grep -q -- "--repo"; then
    GH_REPO=$(echo "$ARGUMENTS" | sed 's/.*--repo[[:space:]]\([^[:space:]]*\).*/\1/')
    GH_FLAG="-R $GH_REPO"
fi

# Optional: --stale-days flag (default: 7)
STALE_DAYS=7
if echo "$ARGUMENTS" | grep -q -- "--stale-days"; then
    STALE_DAYS=$(echo "$ARGUMENTS" | sed 's/.*--stale-days[[:space:]]\([^[:space:]]*\).*/\1/')
fi

STALE_THRESHOLD=$(date -d "${STALE_DAYS} days ago" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null \
  || date -v-${STALE_DAYS}d +%Y-%m-%dT%H:%M:%SZ 2>/dev/null \
  || echo "")

echo "Repo: $GH_REPO"
echo "Staging branch: $STAGING_BRANCH"
echo "Stale threshold: ${STALE_DAYS} days"
```

---

## Phase 1: Issues by Workflow State

Fetch all open issues with `workflow:*` labels. Group and count by state.

```bash
echo ""
echo "=== Pipeline Issues — $(date +%Y-%m-%d) ==="
echo ""

# Workflow states to display (in pipeline order)
STATES="workflow:investigating workflow:building workflow:in-review workflow:remediating workflow:ready-to-build needs-human"

for LABEL in $STATES; do
    ISSUES=$(gh issue list $GH_FLAG \
        --state open \
        --label "$LABEL" \
        --limit 50 \
        --json number,title,updatedAt,assignees \
        --jq '.[] | "#\(.number) \(.title[:60]) [updated: \(.updatedAt[:10])]"' \
        2>/dev/null || echo "")

    COUNT=$(echo "$ISSUES" | grep -c '#' 2>/dev/null || echo 0)
    [ "$COUNT" = "0" ] && [ -z "$ISSUES" ] && COUNT=0

    if [ -n "$ISSUES" ] && [ "$COUNT" -gt 0 ]; then
        echo "[$LABEL] ($COUNT open)"
        echo "$ISSUES" | while IFS= read -r line; do
            echo "  $line"
        done
        echo ""
    else
        echo "[$LABEL] — none"
    fi
done

# Issues with no workflow label (untracked / not yet entered pipeline)
UNTRACKED=$(gh issue list $GH_FLAG \
    --state open \
    --limit 20 \
    --json number,title,labels,createdAt \
    --jq '.[] | select(
        (.labels | map(.name) | any(startswith("workflow:"))) | not
    ) | "#\(.number) \(.title[:60]) [created: \(.createdAt[:10])]"' \
    2>/dev/null || echo "")

UNTRACKED_COUNT=$(echo "$UNTRACKED" | grep -c '#' 2>/dev/null || echo 0)
if [ -n "$UNTRACKED" ] && [ "$UNTRACKED_COUNT" -gt 0 ]; then
    echo "[untracked] ($UNTRACKED_COUNT — not yet in pipeline)"
    echo "$UNTRACKED" | while IFS= read -r line; do
        echo "  $line"
    done
    echo ""
fi

# Decomposition trackers (workflow:decomposed) are NOT work: they are excluded from every
# work count in this report and listed separately. With decomposition.close_parent a tracker
# is CLOSED at decomposition, so query --state all and keep only trackers with unfinished
# `- [ ]` checklist items. <!-- Added: forge#3736 -->
TRACKERS=$(gh issue list $GH_FLAG \
    --state all \
    --label "workflow:decomposed" \
    --limit 100 \
    --json number,title,state,body \
    --jq '.[] | select(.body | test("(?m)^[[:space:]]*[-*+] \\[ \\]")) | "#\(.number) \(.title[:60]) [\(.state | ascii_downcase)]"' \
    2>/dev/null || echo "")
TRACKER_COUNT=$(printf '%s' "$TRACKERS" | grep -c '#' 2>/dev/null || true)
echo "[trackers] (${TRACKER_COUNT:-0} — decomposed parents awaiting children; not counted as work)"
if [ -n "$TRACKERS" ]; then
    echo "$TRACKERS" | while IFS= read -r line; do
        echo "  $line"
    done
fi
echo ""
```

---

## Phase 2: Active PRs

Show open PRs targeting `staging` or any `milestone/*` branch, with age and review status.

```bash
echo "=== Active PRs ==="
echo ""

gh pr list $GH_FLAG \
    --state open \
    --limit 30 \
    --json number,title,headRefName,baseRefName,createdAt,reviews,isDraft \
    --jq '.[] | {
        number: .number,
        title: .title[:55],
        head: .headRefName,
        base: .baseRefName,
        age_days: (((now - (.createdAt | fromdateiso8601)) / 86400) | floor),
        draft: .isDraft,
        review_state: (
            if (.reviews | length) == 0 then "no review"
            elif (.reviews | map(select(.state == "APPROVED")) | length) > 0 then "APPROVED"
            elif (.reviews | map(select(.state == "CHANGES_REQUESTED")) | length) > 0 then "CHANGES REQUESTED"
            else "COMMENTED"
            end
        )
    } | "  PR #\(.number) \(.title) [\(.age_days)d old] [\(.review_state)]\(if .draft then " [DRAFT]" else "" end)\n    → \(.head) → \(.base)"' \
    2>/dev/null || echo "  (none)"

echo ""

# Orphan PRs (#5505): lane PRs (feat/issue-N-lean) whose issue is closed; alert when the oldest is over 24h
ORPHANS=0; OLDEST=0
for ROW in $(gh pr list $GH_FLAG --state open --limit 100 --json number,headRefName,createdAt \
    --jq '.[] | select(.headRefName | test("^feat/issue-[0-9]+-lean$")) | "\(.headRefName|capture("issue-(?<n>[0-9]+)").n):\(.createdAt)"' 2>/dev/null); do
    N=${ROW%%:*}; AGE=$(( $(date +%s) - $(date -d "${ROW#*:}" +%s 2>/dev/null || echo 0) ))
    [ "$(gh issue view "$N" $GH_FLAG --json state --jq .state 2>/dev/null)" = "CLOSED" ] || continue
    gh issue view "$N" $GH_FLAG --json labels --jq '.labels[].name' | grep -qx backport-pending && continue
    ORPHANS=$((ORPHANS+1)); [ "$AGE" -gt "$OLDEST" ] && OLDEST=$AGE
done
echo "Orphan PRs (open, issue closed): $ORPHANS"
[ "$ORPHANS" -gt 0 ] && [ "$OLDEST" -gt 86400 ] && echo "ALERT: orphan PR open for $((OLDEST/3600))h; run: forgedock probe --due"
echo ""
```

---

## Phase 3: Stale Items

Flag issues and PRs with no activity in the last `$STALE_DAYS` days.

```bash
echo "=== Stale Items (no activity > ${STALE_DAYS} days) ==="
echo ""

if [ -z "$STALE_THRESHOLD" ]; then
    echo "  (skipped — could not compute stale threshold on this platform)"
else
    # Stale open issues with workflow labels
    STALE_ISSUES=$(gh issue list $GH_FLAG \
        --state open \
        --limit 100 \
        --json number,title,updatedAt,labels \
        --jq --arg threshold "$STALE_THRESHOLD" \
        '[.[] |
            select(
                (.updatedAt < $threshold) and
                (.labels | map(.name) | any(startswith("workflow:")))
            )
        ] | .[] | "  ISSUE #\(.number) \(.title[:55]) [last updated: \(.updatedAt[:10])] [\(.labels | map(select(.name | startswith("workflow:"))) | .[0].name // "no-workflow")]"' \
        2>/dev/null || echo "")

    STALE_PRS=$(gh pr list $GH_FLAG \
        --state open \
        --limit 50 \
        --json number,title,updatedAt \
        --jq --arg threshold "$STALE_THRESHOLD" \
        '[.[] | select(.updatedAt < $threshold)] |
        .[] | "  PR #\(.number) \(.title[:55]) [last updated: \(.updatedAt[:10])]"' \
        2>/dev/null || echo "")

    if [ -z "$STALE_ISSUES" ] && [ -z "$STALE_PRS" ]; then
        echo "  None — pipeline is moving."
    else
        [ -n "$STALE_ISSUES" ] && echo "$STALE_ISSUES"
        [ -n "$STALE_PRS" ] && echo "$STALE_PRS"
    fi
fi

echo ""
```

---

## Phase 3B: Engine Lease State (FORGE:STATE)

For issues managed by the durable engine, read the `FORGE:STATE` block from each issue body and display lease status. This gives ground-truth stall detection beyond `updatedAt` heuristics. Gracefully degrades — issues without a `FORGE:STATE` block are skipped (they use the Phase 3 timestamp-based detection above).

```bash
echo "=== Engine Lease State ==="
echo ""

# gh --label uses AND filtering, so query each label separately and merge
ENGINE_CANDIDATES=$(
    for LABEL in "workflow:investigating" "workflow:ready-to-build" "workflow:building" "workflow:in-review" "workflow:remediating"; do
        gh issue list $GH_FLAG \
            --state open \
            --label "$LABEL" \
            --limit 100 \
            --json number,title,body 2>/dev/null || echo "[]"
    done | jq -s 'flatten | unique_by(.number)'
)

NOW_MS=$(date +%s)000
ENGINE_OUTPUT=""

while IFS= read -r ROW; do
    NUM=$(echo "$ROW" | jq -r '.number')
    TITLE=$(echo "$ROW" | jq -r '.title[:55]')
    BODY=$(echo "$ROW" | jq -r '.body // ""')

    # Extract FORGE:STATE JSON block from issue body
    STATE_JSON=$(echo "$BODY" | sed -n '/<!-- FORGE:STATE -->/,/<!-- \/FORGE:STATE -->/p' \
        | grep -v '<!-- ' | tr -d '\n' 2>/dev/null || echo "")

    if [ -z "$STATE_JSON" ]; then
        continue  # No engine state — skip, Phase 3 covers this issue via updatedAt
    fi

    TERMINAL=$(echo "$STATE_JSON" | jq -r '.terminal // false' 2>/dev/null || echo "false")
    if [ "$TERMINAL" = "true" ]; then
        continue  # Terminal — not interesting for stall detection
    fi

    LEASE_UNTIL=$(echo "$STATE_JSON" | jq -r '.lease.until // 0' 2>/dev/null || echo "0")
    LEASE_BY=$(echo "$STATE_JSON" | jq -r '.lease.by // "unknown"' 2>/dev/null || echo "unknown")
    PHASE=$(echo "$STATE_JSON" | jq -r '.phase // "unknown"' 2>/dev/null || echo "unknown")

    if [ "$LEASE_UNTIL" -gt "$NOW_MS" ] 2>/dev/null; then
        REMAINING=$(( (LEASE_UNTIL - NOW_MS) / 60000 ))
        ENGINE_OUTPUT="${ENGINE_OUTPUT}  #${NUM} ${TITLE} [${PHASE}] LEASED (${LEASE_BY}, ${REMAINING}m left)\n"
    else
        EXPIRED_AGO=$(( (NOW_MS - LEASE_UNTIL) / 60000 ))
        ENGINE_OUTPUT="${ENGINE_OUTPUT}  #${NUM} ${TITLE} [${PHASE}] STALLED (lease expired ${EXPIRED_AGO}m ago)\n"
    fi
done <<< "$(echo "$ENGINE_CANDIDATES" | jq -c '.[]')"

if [ -z "$ENGINE_OUTPUT" ]; then
    echo "  No engine-managed issues in flight (or none with FORGE:STATE blocks)."
else
    echo -e "$ENGINE_OUTPUT"
fi

echo ""
```

---

## Phase 4: Milestone Progress

Show open milestones with open/closed issue counts and percentage complete.

```bash
echo "=== Milestone Progress ==="
echo ""

MILESTONES=$(gh api repos/$GH_REPO/milestones \
    --jq '.[] | select(.state == "open") | {
        title: .title,
        number: .number,
        open: .open_issues,
        closed: .closed_issues,
        total: (.open_issues + .closed_issues),
        due: (.due_on // "no due date")[:10],
        pct: (if (.open_issues + .closed_issues) > 0 then
            ((.closed_issues / (.open_issues + .closed_issues)) * 100) | floor
            else 0 end)
    } | "\(.title) [\(.pct)% done — \(.closed)/\(.total) issues] [due: \(.due)]"' \
    2>/dev/null || echo "")

if [ -z "$MILESTONES" ]; then
    echo "  No active milestones."
else
    echo "$MILESTONES" | while IFS= read -r line; do
        echo "  $line"
    done
    forgedock integration status --repo "$GH_REPO" 2>/dev/null || true # last green full-suite run (forge#4667)
fi

# forge#4657: lifecycle (FORGE:LIFECYCLE in the milestone description, bin/lean/lifecycle.mjs).
gh api "repos/$GH_REPO/milestones?state=open&per_page=100" \
    --jq '.[] | {t: .title, open: .open_issues, st: (first((.description // "") | capture("FORGE:LIFECYCLE[^{]*\\{[^}]*\"state\":\"(?<s>[^\"]+)\"") | .s) // null)} |
        if (.st == "shipped:staging" or .st == "deployed:default") and .open > 0 then "  SHIPPED_WITH_OPEN \(.t) state=\(.st) open=\(.open)"
        elif .open == 0 then "  EMPTY_BUT_OPEN \(.t) state=\(.st // "building")" else empty end' 2>/dev/null || true
echo ""
```

---

## Phase 5: Bottleneck Summary

Highlight states where issues are piling up or stuck.

```bash
echo "=== Bottleneck Summary ==="
echo ""

INVESTIGATING=$(gh issue list $GH_FLAG --state open --label "workflow:investigating" --limit 100 --json number --jq '. | length' 2>/dev/null || echo 0)
BUILDING=$(gh issue list $GH_FLAG --state open --label "workflow:building" --limit 100 --json number --jq '. | length' 2>/dev/null || echo 0)
IN_REVIEW=$(gh issue list $GH_FLAG --state open --label "workflow:in-review" --limit 100 --json number --jq '. | length' 2>/dev/null || echo 0)
BLOCKED=$(gh issue list $GH_FLAG --state open --label "needs-human" --limit 100 --json number,labels --jq '[.[] | select(.labels | map(.name) | index("workflow:decomposed") | not)] | length' 2>/dev/null || echo 0)  # workflow:decomposed trackers are excluded from work counts
PARKED=$(gh issue list $GH_FLAG --state open --label "remediation-queue" --limit 100 --json number --jq '. | length' 2>/dev/null || echo 0)  # forge#4656: mechanical parks (parked:<code>) wait for /work-on:remediate, not a human
EXTERNAL=$(gh issue list $GH_FLAG --state open --label "needs-human:external" --limit 100 --json number --jq '. | length' 2>/dev/null || echo 0)
READY=$(gh issue list $GH_FLAG --state open --label "workflow:ready-to-build" --limit 100 --json number --jq '. | length' 2>/dev/null || echo 0)

TOTAL_INFLIGHT=$((INVESTIGATING + BUILDING + IN_REVIEW + READY))

echo "  investigating  : $INVESTIGATING"
echo "  ready-to-build : $READY"
echo "  building       : $BUILDING"
echo "  in-review      : $IN_REVIEW"
echo "  needs-human    : $BLOCKED  $([ "$BLOCKED" -gt 0 ] && echo '← ACTION REQUIRED' || true)"
echo "  needs-human:external : $EXTERNAL"
echo "  parked (remediation-queue) : $PARKED"
echo ""
echo "  Total in-flight: $TOTAL_INFLIGHT"

# forge#4656: GATE_DEADLOCK - a ship gate / hold / settle waiting on an issue the scheduler will not admit. Never poll silently.
if [ "$PARKED" -gt 0 ]; then
    gh issue list $GH_FLAG --state open --label "remediation-queue" --limit 20 --json number,labels \
        --jq '.[] | "  GATE_DEADLOCK candidate: #\(.number) \([.labels[].name | select(startswith("parked:"))] | join(","))"' 2>/dev/null || true
    echo "  (a gate waiting on these emits GATE_DEADLOCK issue=#N gate=G age=Nm in the batch report; run /work-on:remediate)"
fi

# forge#4660: Readiness - open external prerequisites per gate, plus the dependency-ordered digest.
for A in "" --digest; do node "${FORGEDOCK_HOME:-${CLAUDE_PLUGIN_ROOT}}/scripts/readiness.mjs" $GH_FLAG $A 2>/dev/null; done

if [ "$BLOCKED" -gt 0 ]; then
    echo ""
    echo "  ⚠  $BLOCKED issue(s) need human attention:"
    gh issue list $GH_FLAG --state open --label "needs-human" --limit 20 \
        --json number,title \
        --jq '.[] | "    #\(.number) \(.title[:70])"' \
        2>/dev/null || true
fi

# #6426: stale holds: forge:hold older than 7 days with no open PR linking the issue (so a forgotten hold cannot block it forever)
HOLD_PRS=$(gh pr list $GH_FLAG --state open --limit 100 --json body --jq '[.[].body // "" | scan("(?i)(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?) #([0-9]+)") | .[0] | tonumber]' 2>/dev/null || echo '[]')
STALE_HOLDS=$(gh issue list $GH_FLAG --state open --label "forge:hold" --limit 100 --json number,title,updatedAt 2>/dev/null \
    | jq -r --argjson linked "$HOLD_PRS" '.[] | select((.updatedAt | fromdateiso8601) < (now - 7*86400) and ([.number] | inside($linked) | not)) | "    #\(.number) \(.title[:70])"' 2>/dev/null || true)
if [ -n "$STALE_HOLDS" ]; then
    echo ""
    echo "  ⚠  stale forge:hold (older than 7 days, no open PR) - release with: forgedock issue release <n>"
    echo "$STALE_HOLDS"
fi

if [ "$IN_REVIEW" -gt 3 ]; then
    echo ""
    echo "  ⚠  Review queue depth is $IN_REVIEW — consider running /review-pr or /orchestrate fast-lane"
fi

echo ""
echo "=== Status complete — $(date +%Y-%m-%d\ %H:%M:%S) ==="
```

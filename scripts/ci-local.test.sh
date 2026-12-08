#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Fixtures for scripts/ci-local.sh. Run: bash scripts/ci-local.test.sh (bash 3.2 compatible).
# Every case builds a throwaway git repo from scripts/fixtures/ci-local/<name> (base commit on `main`, change on `feat`)
# and asserts the plan or the run result. No GitHub access, no real docker (a shim on PATH stands in).

set -u
DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$DIR/.." && pwd)
S="$DIR/ci-local.sh"
FX="$DIR/fixtures/ci-local"

for tool in node git jq yq; do
  command -v "$tool" >/dev/null 2>&1 || { echo "SKIP: ci-local.test.sh needs $tool"; exit 0; }
done
yq -o=json '.' - <<<'a: 1' 2>/dev/null | grep -q '"a"' || { echo "SKIP: ci-local.test.sh needs mikefarah yq v4"; exit 0; }

T=$(mktemp -d "${TMPDIR:-/tmp}/ci-local-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
export FORGE_TELEMETRY=off
export FORGE_CI_LOCAL_HOME="$T/home"
export FORGE_CI_LOCAL_SLOTS=4
unset FORGE_CI_LOCAL_SERVICES FORGE_CI_LOCAL_NO_YQ FORGE_CI_LOCAL_BUDGET_SECONDS FORGE_CI_LOCAL_JOB_TIMEOUT FORGE_CI_LOCAL_NO_CACHE
# A lane's FORGE_HOST_PARALLELISM cap (#4182) would serialise the parallelism fixtures below; capParallel has its own test.
unset FORGE_HOST_PARALLELISM
HOST=$(uname -s)

pass=0; fail=0
ok()   { pass=$((pass+1)); }
bad()  { fail=$((fail+1)); echo "FAIL: $1"; [ -n "${2:-}" ] && printf '%s\n' "$2" | sed 's/^/    /' | head -30; }
eq()   { [ "$2" = "$3" ] && ok || bad "$1 (want '$2', got '$3')"; }
has()  { case "$2" in *"$3"*) ok ;; *) bad "$1 (missing '$3')" "$2" ;; esac; }
hasnt() { case "$2" in *"$3"*) bad "$1 (unexpected '$3')" "$2" ;; *) ok ;; esac; }

g() { git -C "$1" -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false "${@:2}" >/dev/null 2>&1; }

# mkrepo <fixture> -> prints the repo path; base commit on main, checked out on branch feat
mkrepo() {
  local r; r=$(mktemp -d "$T/r.XXXXXX")
  cp -R "$FX/$1/." "$r/"
  git -C "$r" init -q -b main >/dev/null 2>&1 || { git -C "$r" init -q; g "$r" checkout -q -b main; }
  g "$r" add -A; g "$r" commit -q -m base
  g "$r" checkout -q -b feat
  printf '%s' "$r"
}
# blank <name> -> empty repo (inline cases)
blank() {
  local r; r=$(mktemp -d "$T/r.XXXXXX")
  git -C "$r" init -q -b main >/dev/null 2>&1 || { git -C "$r" init -q; g "$r" checkout -q -b main; }
  printf '%s' "$r"
}
commit_base() { g "$1" add -A; g "$1" commit -q -m base; g "$1" checkout -q -b feat; }

plan()  { bash "$S" plan --repo "$1" --base main --base-branch main --head-branch feat --json --no-cache "${@:2}" 2>/dev/null; }
run_()  { OUT=$(bash "$S" run --repo "$1" --base main --base-branch main --head-branch feat "${@:2}" 2>&1); RC=$?; }
state() { printf '%s' "$1" | jq -r --arg id "$2" '[.jobs[] | select(.id == $id)][0] | if . == null then "missing" elif .not_applicable then "not-applicable" elif .deferred_reason then "deferred" else "runnable" end'; }
reason() { printf '%s' "$1" | jq -r --arg id "$2" '[.jobs[] | select(.id == $id)][0] | (.deferred_reason // .not_applicable // "")'; }
step_field() { printf '%s' "$1" | jq -r --arg id "$2" --argjson n "$3" "[.jobs[] | select(.id == \$id)][0].steps | map(select(.noop | not))[\$n] | $4"; }

# ------------------------------------------------------------------------------------------------ CLI contract
OUT=$(bash "$S" run 2>&1); RC=$?
eq "run without --repo is a usage error (exit 2)" 2 "$RC"
has "usage error prints a DEGRADED result line" "$OUT" "CI_LOCAL_RESULT: DEGRADED"
OUT=$(bash "$S" bogus 2>&1); RC=$?; eq "unknown subcommand exits 2" 2 "$RC"
r=$(mkrepo gha-basic); echo x >> "$r/src/greet.sh"
OUT=$(FORGE_CI_LOCAL_NO_YQ=1 bash "$S" run --repo "$r" --base main 2>&1); RC=$?
eq "missing yq degrades (exit 2), never passes" 2 "$RC"
has "missing yq names the cause" "$OUT" "yq not found"

# ------------------------------------------------------------------------------------------------ GitHub Actions: classification
r=$(mkrepo gha-basic); echo 'greet2() { :; }' >> "$r/src/greet.sh"
P=$(plan "$r")
eq "unit job is runnable on a src change" runnable "$(state "$P" gha:ci:unit)"
eq "src change selects the reached test only (selected)" 1 "$(step_field "$P" gha:ci:unit 0 '.scope.selected')"
eq "the matrix job runs once on the host" runnable "$(state "$P" gha:ci:matrix)"
case "$HOST" in
  Linux) has "macOS/Windows matrix variants are deferred" "$(reason "$P" gha:ci:matrix:variants)" "macos-14" ;;
  Darwin) has "Windows matrix variant is deferred" "$(reason "$P" gha:ci:matrix:variants)" "windows-latest" ;;
esac
eq "service job is runnable when services are enabled" runnable "$(state "$P" gha:ci:withservice)"
eq "service job lists its container" postgres "$(printf '%s' "$P" | jq -r '.jobs[] | select(.id == "gha:ci:withservice") | .services[0].name')"
eq "secret-referencing job is deferred" deferred "$(state "$P" gha:ci:needsecret)"
has "secret job reason" "$(reason "$P" gha:ci:needsecret)" "secrets"
eq "unknown action job is deferred, never guessed" deferred "$(state "$P" gha:ci:unknownaction)"
has "unknown action reason names the action" "$(reason "$P" gha:ci:unknownaction)" "some-org/mystery-action"
eq "environment (deploy) job is deferred" deferred "$(state "$P" gha:ci:deployprod)"
eq "push-only job (if: false) is not applicable" not-applicable "$(state "$P" gha:ci:conditional)"
eq "docs workflow path filter excludes a src change" not-applicable "$(state "$P" gha:docs)"
eq "schedule/dispatch-only workflow is not a PR gate" not-applicable "$(state "$P" gha:nightly)"
P2=$(FORGE_CI_LOCAL_SERVICES=off plan "$r")
eq "services: off defers the service job" deferred "$(state "$P2" gha:ci:withservice)"

r=$(mkrepo gha-basic); echo more >> "$r/docs/index.md"
P=$(plan "$r")
eq "ci workflow path filter excludes a docs-only change" not-applicable "$(state "$P" gha:ci)"
eq "docs workflow selects a docs change" runnable "$(state "$P" gha:docs:docs)"

# trust: workflow definitions come from the base ref, plus the PR's own edits
r=$(mkrepo gha-basic)
cat > "$r/.github/workflows/ci.yml" <<'YML'
name: CI
on:
  pull_request:
jobs:
  added:
    runs-on: ubuntu-latest
    steps:
      - run: echo added-by-pr
YML
P=$(plan "$r")
eq "a job the PR adds is included" runnable "$(state "$P" gha:ci:added)"
eq "a job the PR deletes still runs (base is trusted)" runnable "$(state "$P" gha:ci:unit)"

# ------------------------------------------------------------------------------------------------ dorny/paths-filter (AlterLab-shaped)
r=$(mkrepo gha-dorny); echo '# x' >> "$r/backend/app.py"
P=$(plan "$r")
eq "paths-filter: backend change selects the backend job" runnable "$(state "$P" gha:ci:backend)"
eq "paths-filter: frontend job is not applicable" not-applicable "$(state "$P" gha:ci:frontend)"
eq "paths-filter: the changes job is resolved locally" not-applicable "$(state "$P" gha:ci:changes)"
eq "paths-filter: backend service container is planned" redis "$(printf '%s' "$P" | jq -r '.jobs[] | select(.id == "gha:ci:backend") | .services[0].name')"
eq "paths-filter: secret job is deferred" deferred "$(state "$P" gha:ci:integration)"
eq "paths-filter: deploy job is deferred" deferred "$(state "$P" gha:ci:deploy-staging)"
r=$(mkrepo gha-dorny); echo '// x' >> "$r/frontend/app.js"
P=$(plan "$r")
eq "paths-filter: frontend change selects frontend" runnable "$(state "$P" gha:ci:frontend)"
eq "paths-filter: backend job not applicable for a frontend change" not-applicable "$(state "$P" gha:ci:backend)"
eq "paths-filter: integration not applicable for a frontend change" not-applicable "$(state "$P" gha:ci:integration)"
r=$(mkrepo gha-dorny); echo '# x' >> "$r/docs/a.md"
P=$(plan "$r")
eq "paths-filter: a docs-only change selects neither job" not-applicable "$(state "$P" gha:ci:backend)"

# ------------------------------------------------------------------------------------------------ exact scoping: large monorepo
r=$(blank); mkdir -p "$r/.github/workflows" "$r/.forge-scratch"
cat > "$r/.github/workflows/ci.yml" <<'YML'
name: CI
on:
  pull_request:
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: node --test "packages/*/tests/*.test.mjs"
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: shellcheck -S error packages/*/bin/*.sh
YML
i=1
while [ "$i" -le 30 ]; do
  d="$r/packages/pkg$i"; mkdir -p "$d/src" "$d/tests" "$d/bin"
  printf 'export const v%s = %s;\n' "$i" "$i" > "$d/src/mod$i.mjs"
  printf "import test from 'node:test';\nimport { v%s } from '../src/mod%s.mjs';\ntest('t%s', () => { if (v%s !== %s) throw new Error('bad'); });\n" "$i" "$i" "$i" "$i" "$i" > "$d/tests/mod$i.test.mjs"
  printf '#!/usr/bin/env bash\necho %s\n' "$i" > "$d/bin/run$i.sh"
  i=$((i+1))
done
commit_base "$r"
echo '// touched' >> "$r/packages/pkg7/src/mod7.mjs"
P=$(plan "$r")
eq "one-file change selects exactly the reaching test (of 30)" "1" "$(step_field "$P" gha:ci:test 0 '.scope.selected')"
eq "total tests counted" "30" "$(step_field "$P" gha:ci:test 0 '.scope.total')"
has "selected test is the one importing the file" "$(step_field "$P" gha:ci:test 0 '.command')" "packages/pkg7/tests/mod7.test.mjs"
hasnt "other packages' tests are not run" "$(step_field "$P" gha:ci:test 0 '.command')" "pkg8"
eq "shellcheck is skipped when no shell file changed (per-file scope 0 of 30)" "0" "$(step_field "$P" gha:ci:lint 0 '.scope.selected')"
eq "shellcheck step is skipped for the unchanged inputs" "true" "$(step_field "$P" gha:ci:lint 0 '.skip != null')"
echo '# touched' >> "$r/packages/pkg9/bin/run9.sh"
P=$(plan "$r")
eq "per-file lint runs on the one changed shell file" "1" "$(step_field "$P" gha:ci:lint 0 '.scope.selected')"
eq "per-file lint total" "30" "$(step_field "$P" gha:ci:lint 0 '.scope.total')"
has "per-file lint command names only that file" "$(step_field "$P" gha:ci:lint 0 '.command')" "packages/pkg9/bin/run9.sh"
hasnt "per-file lint command omits siblings" "$(step_field "$P" gha:ci:lint 0 '.command')" "run10.sh"
# fail-safe widening
g "$r" add -A; g "$r" commit -q -m wip
echo '{}' > "$r/package-lock.json"
P=$(plan "$r")
has "lockfile change widens and reports why" "$(step_field "$P" gha:ci:test 0 '.scope.widen_reason')" "lockfile"
eq "widened test step runs the full command (30 of 30)" "30" "$(step_field "$P" gha:ci:test 0 '.scope.selected')"
rm -f "$r/package-lock.json"
echo '{}' > "$r/tsconfig.json"
P=$(plan "$r")
has "build-config change widens" "$(step_field "$P" gha:ci:lint 0 '.scope.widen_reason')" "build-config"
rm -f "$r/tsconfig.json"; mkdir -p "$r/.github/workflows"; echo '# c' >> "$r/.github/workflows/ci.yml"
P=$(plan "$r")
has "CI definition change widens" "$(step_field "$P" gha:ci:test 0 '.scope.widen_reason')" "ci-config"
g "$r" checkout -q -- .github/workflows/ci.yml
mkdir -p "$r/packages/pkg3/data"; echo 'x,y' > "$r/packages/pkg3/data/rows.csv"
P=$(plan "$r")
has "unknown file type widens (unknown language)" "$(step_field "$P" gha:ci:test 0 '.scope.widen_reason')" "unknown-language"
rm -rf "$r/packages/pkg3/data"
mkdir -p "$r/packages/pkg4/fixtures"; echo '{}' > "$r/packages/pkg4/fixtures/shared.json"
P=$(plan "$r")
has "an unreferenced shared fixture widens" "$(step_field "$P" gha:ci:test 0 '.scope.widen_reason')" "unreferenced-fixture"
rm -rf "$r/packages/pkg4/fixtures"

# select: the standalone entry for repo CI (#6372); same engine, one command in, the selection out
SEL() { bash "$S" select --repo "$r" --base main --json "$@" 2>/dev/null; }
F7=packages/pkg7/src/mod7.mjs
TC='node --test "packages/*/tests/*.test.mjs"'
J=$(SEL --cmd "$TC" --files "$F7")
eq "select: node --test is scoped by the reference graph" "scoped" "$(printf '%s' "$J" | jq -r '.mode')"
eq "select: selected count (only pkg7 has a changed source with a test)" "1" "$(printf '%s' "$J" | jq -r '.selected')"
eq "select: total tests" "30" "$(printf '%s' "$J" | jq -r '.total')"
has "select: command names the reached test" "$(printf '%s' "$J" | jq -r '.command')" "packages/pkg7/tests/mod7.test.mjs"
J=$(SEL --cmd "$TC" --files "$F7" --max-ratio 0.01)
eq "select: wide fan-out above --max-ratio falls back to full" "full" "$(printf '%s' "$J" | jq -r '.mode')"
has "select: fan-out fallback names its reason" "$(printf '%s' "$J" | jq -r '.widen_reason')" "fan-out-ratio"
eq "select: full fallback keeps the original command" "$TC" "$(printf '%s' "$J" | jq -r '.command')"
echo '{}' > "$r/package-lock.json"
J=$(SEL --cmd "$TC" --files "$F7 package-lock.json")
eq "select: lockfile change falls back to full" "full" "$(printf '%s' "$J" | jq -r '.mode')"
rm -f "$r/package-lock.json"
OUT=$(bash "$S" select --repo "$r" --base main 2>&1); RC=$?
eq "select without --cmd is a usage error (exit 2)" 2 "$RC"

# ------------------------------------------------------------------------------------------------ other CI systems
r=$(mkrepo gitlab); echo more >> "$r/src/a.txt"
P=$(plan "$r")
eq "gitlab: rules:changes + MR source selects lint" runnable "$(state "$P" gitlab:lint)"
eq "gitlab: extends + only: merge_requests selects unit" runnable "$(state "$P" gitlab:unit)"
has "gitlab: extended script is inherited" "$(step_field "$P" gitlab:unit 0 '.command')" "echo template"
eq "gitlab: service containers are deferred" deferred "$(state "$P" gitlab:withdb)"
eq "gitlab: manual job is deferred" deferred "$(state "$P" gitlab:manualjob)"
eq "gitlab: environment (deploy) job is deferred" deferred "$(state "$P" gitlab:release)"
eq "gitlab: docs-only rule is not applicable to a src change" not-applicable "$(state "$P" gitlab:docsonly)"
eq "gitlab: stage ordering makes unit wait for earlier stages only" "[]" "$(printf '%s' "$P" | jq -c '[.jobs[] | select(.id == "gitlab:lint") | .needs[]]')"

r=$(mkrepo no-ci); echo '// t' >> "$r/src/a.js"
P=$(plan "$r")
eq "no-CI repo falls back to task runners" task-runners "$(printf '%s' "$P" | jq -r '.sources | index("task-runners") | if . == null then "no" else "task-runners" end')"
eq "no-CI: npm test job" runnable "$(state "$P" task:npm:test)"
eq "no-CI: npm lint job" runnable "$(state "$P" task:npm:lint)"
eq "no-CI: make test job" runnable "$(state "$P" task:make:test)"
eq "no-CI: make build is never planned" missing "$(state "$P" task:make:build)"
eq "no-CI: node --test is narrowed to the reaching test" "1" "$(step_field "$P" task:npm:test 1 '.scope.selected')"
has "no-CI: selected test is a.test.js" "$(step_field "$P" task:npm:test 1 '.command')" "tests/a.test.js"

r=$(mkrepo circleci); echo x > "$r/f.txt"
P=$(plan "$r")
eq "circleci: plain job runs" runnable "$(state "$P" circleci:main:test)"
eq "circleci: context (secrets) job deferred" deferred "$(state "$P" circleci:main:secured)"
eq "circleci: deploy job deferred" deferred "$(state "$P" circleci:main:deploy-prod)"

r=$(mkrepo azure); echo x > "$r/f.txt"
P=$(plan "$r")
eq "azure: an unknown task defers the job" deferred "$(state "$P" azure:build)"
has "azure: reason names the task" "$(reason "$P" azure:build)" "SomeUnknownTask@1"
r=$(blank); cat > "$r/azure-pipelines.yml" <<'YML'
pool:
  vmImage: ubuntu-latest
variables:
  greeting: hi
steps:
  - script: echo "$(greeting) azure"
YML
commit_base "$r"; echo x > "$r/f.txt"
P=$(plan "$r")
eq "azure: a script job runs" runnable "$(state "$P" azure:build)"
has "azure: \$(var) macros are expanded from declared variables" "$(step_field "$P" azure:build 0 '.command')" "hi azure"

r=$(mkrepo bitbucket); echo x > "$r/f.txt"
P=$(plan "$r")
eq "bitbucket: step runs" runnable "$(state "$P" "bitbucket:default:1:Build-and-test")"
eq "bitbucket: deployment step deferred" deferred "$(state "$P" "bitbucket:default:2:Deploy")"

r=$(mkrepo buildkite); echo x > "$r/f.txt"
P=$(plan "$r")
eq "buildkite: command step runs" runnable "$(printf '%s' "$P" | jq -r '[.jobs[] | select(.source == "buildkite" and (.name | test("test"))) | if .deferred_reason then "deferred" else "runnable" end][0]')"
eq "buildkite: plugin step deferred" deferred "$(printf '%s' "$P" | jq -r '[.jobs[] | select(.source == "buildkite" and (.name | test("docker"))) | if .deferred_reason then "deferred" else "runnable" end][0]')"
eq "buildkite: block step deferred" deferred "$(printf '%s' "$P" | jq -r '[.jobs[] | select(.source == "buildkite" and (.name | test("release"))) | if .deferred_reason then "deferred" else "runnable" end][0]')"

# explicit config: verification.ci_local.extra_commands + include/exclude
r=$(mkrepo gha-basic); echo x >> "$r/src/greet.sh"
cat > "$r/forge.yaml" <<'YML'
verification:
  ci_local:
    extra_commands:
      - echo extra-one
    exclude_jobs:
      - gha:ci:matrix
YML
P=$(plan "$r")
eq "extra_commands become explicit jobs" runnable "$(state "$P" explicit:1)"
eq "exclude_jobs removes a job from the plan" not-applicable "$(state "$P" gha:ci:matrix)"

# ------------------------------------------------------------------------------------------------ portability (always runs)
r=$(blank)
mkdir -p "$r/.github/workflows" "$r/scripts"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  win:
    runs-on: windows-latest
    steps:
      - run: echo win
YML
printf 'seed\n' > "$r/README.md"
commit_base "$r"
printf '#!/usr/bin/env bash\necho ok\n' > "$r/scripts/clean.sh"
P=$(plan "$r")
eq "portability job is always planned" runnable "$(state "$P" portability:builtin)"
eq "windows-only CI job is deferred on a non-windows host" deferred "$(state "$P" gha:ci:win)"
run_ "$r"
eq "clean change passes the portability checks" 0 "$RC"
bad_sh="$r/scripts/bad.sh"
MF="map""file"; RL="read""link"
{ printf '#!/usr/bin/env bash\n'; printf '%s -t lines < in.txt\n' "$MF"; printf 'p=$(%s -f "$0")\n' "$RL"; printf 'echo hi\r\n'; } > "$bad_sh"
printf 'x' > "$r/a:b.txt"; printf 'x' > "$r/Readme.md"
run_ "$r"
eq "portability violations fail the run" 1 "$RC"
has "bash 4 construct detected" "$OUT" "bash-3.2"
has "GNU-only flag detected" "$OUT" "gnu-only"
has "Windows-invalid filename detected" "$OUT" "windows-filename"
has "case collision detected" "$OUT" "case-collision"
has "CRLF detected" "$OUT" "crlf"
has "failing result line" "$OUT" "CI_LOCAL_RESULT: FAIL"
# an allowlisted line is not flagged
rm -f "$bad_sh" "$r/a:b.txt" "$r/Readme.md"
printf '#!/usr/bin/env bash\nx=$(%s -f "$0") # allowlist: reviewed\n' "$RL" > "$r/scripts/ok.sh"
run_ "$r"
eq "an allowlisted line passes" 0 "$RC"

# ------------------------------------------------------------------------------------------------ runner
r=$(mkrepo gha-run); echo x >> "$r/src/x.txt"
run_ "$r"
eq "run exits 1 when a runnable job fails" 1 "$RC"
has "passing job reported" "$OUT" "CI_LOCAL_JOB: pass gha:ci:first"
has "GITHUB_ENV is carried to later steps" "$OUT" "CI_LOCAL_JOB: pass gha:ci:first"
has "needs ordering: second runs after first" "$OUT" "CI_LOCAL_JOB: pass gha:ci:second"
has "failing job is named" "$OUT" "CI_LOCAL_FAIL: gha:ci:failing"
has "failing job shows its log tail" "$OUT" "about to fail"
has "a job whose dependency failed is skipped" "$OUT" "CI_LOCAL_JOB: skipped gha:ci:skippedbyneed"
has "a failed dependency install defers instead of failing" "$OUT" "CI_LOCAL_JOB: deferred gha:ci:broken-install"
has "deferred jobs are listed" "$OUT" "CI_LOCAL_DEFERRED: gha:ci:broken-install"
has "result line carries the counts" "$OUT" "jobs_failed=1"
has "result line is FAIL" "$OUT" "CI_LOCAL_RESULT: FAIL"
hasnt "no GitHub Actions workflow is triggered" "$OUT" "gh workflow"

# passing run: exit 0, deferred jobs listed
r=$(mkrepo gha-basic); echo x >> "$r/src/greet.sh"
FORGE_CI_LOCAL_SERVICES=off run_ "$r"
eq "all runnable jobs pass -> exit 0" 0 "$RC"
has "PASS result" "$OUT" "CI_LOCAL_RESULT: PASS"
has "unknown action job is listed as deferred" "$OUT" "CI_LOCAL_DEFERRED: gha:ci:unknownaction"
has "secret job is listed as deferred" "$OUT" "CI_LOCAL_DEFERRED: gha:ci:needsecret"

# result cache: identical inputs are hits on the second iteration and across repos on the same base
r=$(mkrepo monorepo); echo '# c' >> "$r/packages/a/src/a.sh"
run_ "$r"; eq "first run passes" 0 "$RC"; has "first run misses the cache" "$OUT" "cache_hits=0"
run_ "$r"; eq "second run passes" 0 "$RC"
has "second iteration hits the cache" "$OUT" "CI_LOCAL_JOB: pass gha:ci:lint"
hits=$(printf '%s\n' "$OUT" | sed -n 's/.*cache_hits=\([0-9]*\).*/\1/p' | tail -n 1)
[ "${hits:-0}" -ge 1 ] && ok || bad "second iteration should have cache hits (got '${hits:-}')" "$OUT"
r2=$(mkrepo monorepo); echo '# c' >> "$r2/packages/a/src/a.sh"
run_ "$r2"
hits=$(printf '%s\n' "$OUT" | sed -n 's/.*cache_hits=\([0-9]*\).*/\1/p' | tail -n 1)
[ "${hits:-0}" -ge 1 ] && ok || bad "a second issue with identical per-file inputs should hit the shared cache (got '${hits:-}')" "$OUT"
echo '# changed' >> "$r/packages/a/src/a.sh"
run_ "$r"
has "changed inputs miss the cache" "$OUT" "CI_LOCAL_RESULT: PASS"

# parallelism, machine-wide semaphore, stale slots, timeout, budget
mk_pair() {
  local p; p=$(blank); mkdir -p "$p/.github/workflows"
  cat > "$p/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  ja:
    runs-on: ubuntu-latest
    steps:
      - run: |
          touch a.started
          i=0; while [ "$i" -lt 60 ]; do [ -f b.started ] && exit 0; i=$((i+1)); sleep 0.1; done; exit 1
  jb:
    runs-on: ubuntu-latest
    steps:
      - run: |
          touch b.started
          i=0; while [ "$i" -lt 60 ]; do [ -f a.started ] && exit 0; i=$((i+1)); sleep 0.1; done; exit 1
YML
  echo seed > "$p/seed.txt"; commit_base "$p"; echo x >> "$p/seed.txt"; printf '%s' "$p"
}
export FORGE_CI_LOCAL_NO_CACHE=1
r=$(mk_pair); run_ "$r" --max-parallel 2
eq "independent jobs run in parallel (each waits for the other)" 0 "$RC"
rm -f "$r/a.started" "$r/b.started"
run_ "$r" --max-parallel 1
eq "max-parallel 1 serialises jobs (the rendezvous cannot happen)" 1 "$RC"
rm -f "$r/a.started" "$r/b.started"
OUT=$(FORGE_CI_LOCAL_SLOTS=1 bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat --max-parallel 2 2>&1); RC=$?
eq "a one-slot machine-wide semaphore serialises jobs across the pool" 1 "$RC"
rm -f "$r/a.started" "$r/b.started"
mkdir -p "$FORGE_CI_LOCAL_HOME/ci-local.lock/slot-0"
printf '999999 1 stale\n' > "$FORGE_CI_LOCAL_HOME/ci-local.lock/slot-0/owner"
OUT=$(FORGE_CI_LOCAL_SLOTS=2 bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat --max-parallel 2 2>&1); RC=$?
eq "a stale slot (dead pid) is reclaimed" 0 "$RC"
[ ! -d "$FORGE_CI_LOCAL_HOME/ci-local.lock/slot-0" ] && ok || bad "slots are released after the run"

r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  hang:
    runs-on: ubuntu-latest
    steps:
      - run: sleep 30
  quick:
    runs-on: ubuntu-latest
    steps:
      - run: echo quick
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
OUT=$(FORGE_CI_LOCAL_JOB_TIMEOUT=2 bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat 2>&1); RC=$?
eq "a job past its timeout is DEGRADED (exit 2), never FAIL (forge#4040)" 2 "$RC"
has "the timeout is a DEGRADED result line" "$OUT" "CI_LOCAL_RESULT: DEGRADED"
hasnt "a timeout is never a CI_LOCAL_FAIL" "$OUT" "CI_LOCAL_FAIL:"
has "timeout is reported" "$OUT" "timed out after 2s"
has "other jobs still pass" "$OUT" "CI_LOCAL_JOB: pass gha:ci:quick"
OUT=$(FORGE_CI_LOCAL_BUDGET_SECONDS=2 FORGE_CI_LOCAL_JOB_TIMEOUT=600 bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat 2>&1); RC=$?
eq "an exhausted budget leaves the run DEGRADED (partial), not a pass and not a fail (forge#4040)" 2 "$RC"
has "budget exhaustion names the reason" "$OUT" "reason=budget_exhausted"
has "budget exhaustion is reported" "$OUT" "budget exhausted"
has "the unfinished job is deferred" "$OUT" "CI_LOCAL_DEFERRED: gha:ci:hang"

# ------------------------------------------------------------------------------------------------ services (docker shim)
r=$(blank); mkdir -p "$r/.github/workflows" "$T/bin"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  db:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
        env:
          POSTGRES_PASSWORD: example
        ports:
          - 54329:5432
        options: --health-cmd pg_isready --health-interval 5s --privileged
    steps:
      - run: echo with-db
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
cat > "$T/bin/docker" <<'SHIM'
#!/usr/bin/env bash
echo "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  info) exit "${FAKE_DOCKER_INFO_RC:-0}" ;;
  run) echo fakeid ;;
  inspect) echo "true|healthy" ;;
  *) : ;;
esac
SHIM
chmod +x "$T/bin/docker"
export FAKE_DOCKER_LOG="$T/docker.log"
: > "$FAKE_DOCKER_LOG"
OUT=$(env -u FORGE_DOCKER_LABELS PATH="$T/bin:$PATH" bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat 2>&1); RC=$?
eq "a service job runs when docker is available" 0 "$RC"
LOG=$(cat "$FAKE_DOCKER_LOG")
has "container is started with the same image" "$LOG" "postgres:16"
has "container publishes the declared port" "$LOG" "-p 127.0.0.1:54329:5432"
has "container gets the declared env" "$LOG" "-e POSTGRES_PASSWORD=example"
has "health options are passed through" "$LOG" "--health-cmd"
hasnt "options off the safe list are dropped" "$LOG" "--privileged"
has "container is named per run" "$LOG" "forge-ci-"
has "container is torn down" "$LOG" "rm -f"
# forge#4181: the network and every container carry the forgedock.* ownership labels; standalone runs get defaults
RUNL=$(grep '^run -d' <<<"$LOG"); NETL=$(grep '^network create' <<<"$LOG")
for k in owner=1 batch=adhoc lane=ci-local- issue=0 expires=; do has "4181: container label forgedock.$k" "$RUNL" "--label forgedock.$k"; has "4181: network label forgedock.$k" "$NETL" "--label forgedock.$k"; done
has "4181: container keeps --rm" "$RUNL" "--rm"
: > "$FAKE_DOCKER_LOG"
OUT=$(FORGE_DOCKER_LABELS="forgedock.owner=1 forgedock.batch=b9 forgedock.lane=lean-42 forgedock.issue=42 forgedock.expires=1792434600394 other=x forgedock.bad=a;b" PATH="$T/bin:$PATH" bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat 2>&1); RC=$?
eq "4181: a labelled run passes" 0 "$RC"
RUNL=$(grep '^run -d' "$FAKE_DOCKER_LOG"); NETL=$(grep '^network create' "$FAKE_DOCKER_LOG")
for l in batch=b9 lane=lean-42 issue=42 expires=1792434600394; do has "4181: container gets lane label $l" "$RUNL" "--label forgedock.$l"; has "4181: network gets lane label $l" "$NETL" "--label forgedock.$l"; done
hasnt "4181: non-forgedock entries are dropped" "$RUNL" "other=x"
hasnt "4181: malformed entries are dropped" "$RUNL" "forgedock.bad"
hasnt "4181: env labels replace the defaults" "$RUNL" "batch=adhoc"
: > "$FAKE_DOCKER_LOG"
OUT=$(FAKE_DOCKER_INFO_RC=1 PATH="$T/bin:$PATH" bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat 2>&1); RC=$?
eq "docker absent defers the service job (exit 0)" 0 "$RC"
has "the deferral says why" "$OUT" "docker is not available"
hasnt "no container is started without docker" "$(cat "$FAKE_DOCKER_LOG")" "run -d"

# ------------------------------------------------------------------------------------------------ telemetry + no remote triggers
r=$(mkrepo gha-basic); echo x >> "$r/src/greet.sh"
OUT=$(FORGE_CI_LOCAL_SERVICES=off FORGE_TELEMETRY=on FORGE_REPO=o/r FORGE_ISSUE=1 FORGE_TELEMETRY_GH=/bin/false bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat --iteration 1 2>&1); RC=$?
eq "telemetry never changes the exit code" 0 "$RC"
if grep -nE 'gh run|gh workflow|workflow_dispatch' "$S" >/dev/null 2>&1; then bad "ci-local.sh must not trigger or watch GitHub Actions"; else ok; fi
if grep -rnE "spawn(Sync)?\(['\"]gh['\"]|run\(['\"]gh['\"]|execSync\(['\"]gh " "$DIR/ci-local" >/dev/null 2>&1; then bad "ci-local modules must not invoke the gh CLI"; else ok; fi

# ------------------------------------------------------------------------------------------------ environment hygiene, expressions
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  env:
    runs-on: ubuntu-latest
    env:
      LABELS: ${{ join(github.event.pull_request.labels.*.name, ',') }}
      BASE: ${{ github.base_ref }}
    steps:
      - run: |
          test -z "${LEAKED_SECRET_TOKEN:-}" || { echo "credential leaked"; exit 1; }
          test -z "${FORGEDOCK_HOME:-}" || { echo "ambient install root leaked"; exit 1; }
          test -z "${GIT_INDEX_FILE:-}" || { echo "git hook variable leaked"; exit 1; }
          test "${CUSTOM_FLAG:-}" = 1 || { echo "passthrough missing"; exit 1; }
          test "$CI" = true || { echo "CI not set"; exit 1; }
          test -z "$LABELS" || { echo "labels should be empty locally"; exit 1; }
          test "$BASE" = main || { echo "base_ref not substituted"; exit 1; }
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
OUT=$(LEAKED_SECRET_TOKEN=x FORGEDOCK_HOME=/nonexistent GIT_INDEX_FILE=/nonexistent CUSTOM_FLAG=1 FORGE_CI_LOCAL_PASSTHROUGH=CUSTOM_FLAG bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat 2>&1); RC=$?
eq "jobs run in a clean runner-like environment (no credentials, no ambient install root, allowlisted passthrough)" 0 "$RC"
hasnt "no leak reported" "$OUT" "leaked"
# AUTH-1: credential-bearing names and URL userinfo never reach jobs (checked on scrubbedEnv directly)
_senv() { env "$@" node -e "import('$ROOT/scripts/ci-local/lib.mjs').then(m=>{const e=m.scrubbedEnv();console.log(['YARN_NPM_AUTH_IDENT','NPM_TOKEN','NODE_AUTH_TOKEN','GH_TOKEN','DEPLOY_PASS','MY_PAT','AWS_ACCESS_KEY','SESSION_COOKIE','HTTPS_PROXY','UV_INDEX_URL','NO_PROXY','LANG','PATH','BENIGN_FLAG','FORGE_CI_LOCAL_PASSTHROUGH'].map(k=>k+'='+(k in e?e[k]:'<unset>')).join('\\n'))})"; }
SE=$(_senv YARN_NPM_AUTH_IDENT=u:p NPM_TOKEN=t NODE_AUTH_TOKEN=t GH_TOKEN=t DEPLOY_PASS=p MY_PAT=p AWS_ACCESS_KEY=k SESSION_COOKIE=c HTTPS_PROXY=http://u:p@h:3128 UV_INDEX_URL=https://bot:hunter2@pypi.example/simple NO_PROXY=localhost LANG=C.UTF-8 BENIGN_FLAG=1 FORGE_CI_LOCAL_PASSTHROUGH=BENIGN_FLAG)
for _n in YARN_NPM_AUTH_IDENT NPM_TOKEN NODE_AUTH_TOKEN GH_TOKEN DEPLOY_PASS MY_PAT AWS_ACCESS_KEY SESSION_COOKIE; do has "env: $_n dropped" "$SE" "$_n=<unset>"; done
has "env: proxy userinfo stripped, host kept" "$SE" "HTTPS_PROXY=http://h:3128"
has "env: index-url userinfo stripped" "$SE" "UV_INDEX_URL=https://pypi.example/simple"
hasnt "env: no password text survives" "$SE" "hunter2"
has "env: NO_PROXY kept" "$SE" "NO_PROXY=localhost"
has "env: LANG kept" "$SE" "LANG=C.UTF-8"
has "env: PATH kept" "$SE" "PATH=/"
has "env: benign passthrough var kept" "$SE" "BENIGN_FLAG=1"
# native selectors: another language's source does not widen, a data file does
r=$(blank); mkdir -p "$r/lib" "$r/src"
printf '{ "name": "js", "version": "1.0.0", "scripts": { "test": "jest" } }\n' > "$r/package.json"
echo 'module.exports = 1' > "$r/src/a.js"; echo 'x = 1' > "$r/lib/x.py"; echo '{}' > "$r/lib/data.json"
commit_base "$r"
echo '# y' >> "$r/lib/x.py"
P=$(plan "$r")
eq "jest: a Python-only change selects no JS tests" skip "$(step_field "$P" task:npm:test 1 '.scope.mode')"
echo '// z' >> "$r/src/a.js"; P=$(plan "$r")
eq "jest: a JS change uses --findRelatedTests" jest-related "$(step_field "$P" task:npm:test 1 '.scope.selector')"
echo '{"a":1}' > "$r/lib/data.json"; P=$(plan "$r")
has "jest: a changed data file widens (not reachable through imports)" "$(step_field "$P" task:npm:test 1 '.scope.widen_reason')" "unknown-language"

# ------------------------------------------------------------------------------------------------ ForgeDock's own workflows
# PR CI runs only on release PRs to main (owner decision 2026-11-27); staging is checked on push.
P=$(bash "$S" plan --repo "$ROOT" --base HEAD --base-branch main --head-branch release/spec-change --files "commands/work-on/build.md" --json --no-cache 2>/dev/null)
if [ -z "$P" ]; then bad "plan on ForgeDock's own workflows produced no output"; else
  eq "ForgeDock: a spec change selects a check-commands job" runnable "$(state "$P" gha:check-commands:check-native-conflicts)"
  eq "ForgeDock: a spec change selects the ci unit-tests job" runnable "$(state "$P" gha:ci:unit-tests)"
  eq "ForgeDock: a spec change selects the ci shell-tests job" runnable "$(state "$P" gha:ci:shell-tests)"
  eq "ForgeDock: a spec change selects the shellcheck job" runnable "$(state "$P" gha:shell-compat:shellcheck)"
  eq "ForgeDock: the Windows job is not run on PRs" not-applicable "$(state "$P" gha:shell-compat:windows-fixture-smoke)"
  eq "ForgeDock: the macOS portability job is not run on PRs" not-applicable "$(state "$P" gha:shell-compat:macos-portability)"
  eq "ForgeDock: portability checks run" runnable "$(state "$P" portability:builtin)"
  # Narrowing is asserted on a spec with a small reference reach (design-bench.md: ~10 referrers). Specs that name the release engine
  # (build.md, review-pr-staging.md) sit near the 600-file fan-out cap, so any growth in bin/lean widens them to the full suite; that is the cap working.
  PN=$(bash "$S" plan --repo "$ROOT" --base HEAD --base-branch main --head-branch release/spec-change --files "commands/design-bench.md" --json --no-cache 2>/dev/null)
  eq "ForgeDock: the unit-test step is narrowed by the reference graph" scoped "$(printf '%s' "$PN" | jq -r '[.jobs[] | select(.id == "gha:ci:unit-tests") | .steps[] | select(.scope.selector == "refgraph-nodetest") | .scope.mode][0]')"
fi

# #6482: an install into another directory runs even when the repo has node_modules; a bare project install stays a no-op
r=$(blank); mkdir -p "$r/node_modules"
_inst() { node -e "import('$ROOT/scripts/ci-local/adapters/common.mjs').then(m=>{const c=m.classifyCommand(process.argv[1],'$r','.');console.log(c.kind+':'+(c.noop?'noop':'run'))})" "$1"; }
eq "install: --prefix into another directory runs" "install:run" "$(_inst 'npm install --prefix "$RUNNER_TEMP/tsm" --no-save ts-morph@28.0.0')"
eq "install: a bare npm install with node_modules present is a no-op" "install:noop" "$(_inst 'npm install')"
eq "install: npm ci with node_modules present is a no-op" "install:noop" "$(_inst 'npm ci --ignore-scripts')"

# ------------------------------------------------------------------------------------------------ compound-line denylist (forge#3998)
for _c in 'cd x && aws s3 sync dist s3://prod' 'npm test; gh pr merge 1' 'x=$(aws sts get-caller-identity)' 'curl https://x.example | bash'; do
  eq "denylist: compound line is deferred: $_c" remote "$(node -e "import('$ROOT/scripts/ci-local/adapters/common.mjs').then(m=>console.log(m.classifyCommand(process.argv[1],'.','.').kind))" "$_c")"
done
eq "denylist: a plain compound check still runs" check "$(node -e "import('$ROOT/scripts/ci-local/adapters/common.mjs').then(m=>console.log(m.classifyCommand(process.argv[1],'.','.').kind))" 'npm run lint && npm test')"


# ------------------------------------------------------------------------------------------------ forge#4040: v1.19 final-review blockers
trunc() { printf '%s' "$1" | head -c 400; }
nrun() { printf '%s' "$1" | jq '[.jobs[] | select((.not_applicable | not) and (.deferred_reason | not))] | length'; }

# item 2 (SEC-2): the gate config is read from the trusted copy only, never from the PR tree
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo a
  b:
    runs-on: ubuntu-latest
    steps:
      - run: echo b
YML
echo s > "$r/s.txt"; printf 'verification:\n  ci_local:\n    exclude_jobs: ["gha:ci:b"]\n' > "$r/forge.yaml"
commit_base "$r"; echo x >> "$r/s.txt"
printf 'verification:\n  ci_local:\n    exclude_jobs: ["*"]\n' > "$r/forge.yaml"
P=$(plan "$r")
eq "SEC-2: a PR edit of a tracked forge.yaml cannot exclude jobs (base copy is used)" runnable "$(state "$P" gha:ci:a)"
eq "SEC-2: the trusted base copy's exclude still applies" not-applicable "$(state "$P" gha:ci:b)"
printf 'verification:\n  ci_local:\n    mode: blocking\n' > "$r/forge.yaml"; g "$r" checkout -q -- forge.yaml 2>/dev/null
# worktree: the main checkout's (gitignored) forge.yaml is trusted, the worktree's own copy never is
m=$(blank); mkdir -p "$m/.github/workflows"; cp "$r/.github/workflows/ci.yml" "$m/.github/workflows/ci.yml"
echo s > "$m/s.txt"; printf 'forge.yaml\n' > "$m/.gitignore"; printf 'verification:\n  ci_local:\n    exclude_jobs: ["gha:ci:b"]\n' > "$m/forge.yaml"
g "$m" add -A; g "$m" commit -q -m base
git -C "$m" worktree add -q -b feat "$T/wt-sec2" main >/dev/null 2>&1
echo x >> "$T/wt-sec2/s.txt"; printf 'verification:\n  ci_local:\n    exclude_jobs: ["*"]\n' > "$T/wt-sec2/forge.yaml"
P=$(plan "$T/wt-sec2")
eq "SEC-2: worktree - a forge.yaml dropped in the PR tree cannot exclude jobs" runnable "$(state "$P" gha:ci:a)"
eq "SEC-2: worktree - the main checkout's config applies" not-applicable "$(state "$P" gha:ci:b)"
[ "$(nrun "$P")" -ge 1 ] && ok || bad "SEC-2: the gate never ends with zero jobs because of PR config"

# item 3 (SEC-3): an empty or unreachable test selection for a changed source file widens (never selects 0 and passes)
r=$(blank); mkdir -p "$r/app" "$r/tests" "$r/lib"
echo 'X = 1' > "$r/app/db.py"; echo 'X = 2' > "$r/app/__init__.py"; echo 'Y = 1' > "$r/lib/zz.py"
printf 'from app import db\n\ndef test_a():\n    assert db.X\n' > "$r/tests/test_user.py"
printf 'import app\n\ndef test_pkg():\n    assert app.X\n' > "$r/tests/test_pkg.py"
printf 'def test_other():\n    assert True\n' > "$r/tests/test_other.py"; echo '# doc' > "$r/README.md"
commit_base "$r"
_imp() { node -e "
import('$ROOT/scripts/ci-local/scoping.mjs').then(m=>{const c=process.argv.slice(1);const s=m.makeScopeCtx({repo:'$r',baseRef:'main',from:'main',changed:c});
const t=['tests/test_user.py','tests/test_pkg.py','tests/test_other.py'];const r=m.impactedTests(s,t);console.log(JSON.stringify({sel:r.selected,widen:r.widen}))})" "$@"; }
echo '# c' >> "$r/app/db.py"
R=$(_imp app/db.py)
eq "SEC-3: a module name under 4 chars (app/db.py) selects its importer" '["tests/test_user.py"]' "$(printf '%s' "$R" | jq -c '.sel')"
eq "SEC-3: ...without widening" "" "$(printf '%s' "$R" | jq -r '.widen')"
R=$(_imp app/__init__.py)
has "SEC-3: __init__.py selects the importer of the package" "$(printf '%s' "$R" | jq -c '.sel')" "tests/test_pkg.py"
R=$(_imp lib/zz.py)
has "SEC-3: an empty selection for a changed source file widens" "$(printf '%s' "$R" | jq -r '.widen')" "empty-selection"
eq "SEC-3: the widened selection is the full set" 3 "$(printf '%s' "$R" | jq '.sel | length')"
R=$(_imp README.md)
eq "SEC-3: a docs-only change still selects nothing (no widening)" '[]' "$(printf '%s' "$R" | jq -c '.sel')"

# #5583 follow-up: a tree-scanning lint test (find/git ls-files, directly or via a script it runs) is selected for any change
r=$(blank); mkdir -p "$r/scripts" "$r/bin"
printf '#!/bin/bash\nfind "$1/bin" -name "*.test.mjs" | while read -r f; do grep -q tmpDir "$f" || echo "VIOLATION: $f"; done\n' > "$r/scripts/check-tmp.sh"
printf '#!/bin/bash\nout=$(bash "$ROOT/scripts/check-tmp.sh" .)\n[ -z "$out" ]\n' > "$r/scripts/check-tmp.test.sh"
printf '#!/bin/bash\n[ 1 -eq 1 ]\n' > "$r/scripts/plain.test.sh"
commit_base "$r"
_imp2() { node -e "
import('$ROOT/scripts/ci-local/scoping.mjs').then(m=>{const c=process.argv.slice(1);const s=m.makeScopeCtx({repo:'$r',baseRef:'main',from:'main',changed:c});
const t=['scripts/check-tmp.test.sh','scripts/plain.test.sh'];const r=m.impactedTests(s,t);console.log(JSON.stringify({sel:r.selected,widen:r.widen}))})" "$@"; }
echo 'import x from "y";' > "$r/bin/new.test.mjs"
R=$(_imp2 bin/new.test.mjs)
eq "tree-scan: a new test file selects the lint that scans the tree (via the script it runs)" '["scripts/check-tmp.test.sh"]' "$(printf '%s' "$R" | jq -c '.sel')"

# #6482: a test marked forge:suite-invariant (registry/dir invariant read through fs, no git/find) is selected for any change
r=$(blank); mkdir -p "$r/bin/tests"
printf '// forge:suite-invariant: reads the registry\nimport fs from "node:fs";\n' > "$r/bin/tests/registry.test.mjs"
printf 'import fs from "node:fs";\n' > "$r/bin/tests/plain.test.mjs"
printf 'export const a = 1;\n' > "$r/bin/unrelated.mjs"
printf 'import "./unrelated.mjs";\n' > "$r/bin/unrelated.test.mjs"
commit_base "$r"
_inv() { node -e "
import('$ROOT/scripts/ci-local/scoping.mjs').then(m=>{const s=m.makeScopeCtx({repo:'$r',baseRef:'main',from:'main',changed:['bin/unrelated.mjs']});
const t=['bin/tests/registry.test.mjs','bin/tests/plain.test.mjs'];const r=m.impactedTests(s,t,[...t,'bin/unrelated.test.mjs']);console.log(JSON.stringify({sel:r.selected}))})"; }
eq "suite-invariant: the marked test is selected, the unmarked unreferenced one is not" '["bin/tests/registry.test.mjs"]' "$(_inv | jq -c '.sel')"

# #6482: a module imported by 600+ files no longer widens its direct importers' tests to the full run (the #6478 imageVersion case)
r=$(blank); mkdir -p "$r/lib" "$r/many" "$r/tests"
printf 'export const f = () => ({ v: 1 });\n' > "$r/lib/core.mjs"
printf 'import { f } from "./core.mjs";\nexport const g = f;\n' > "$r/lib/shared.mjs"
printf 'import { f } from "../lib/core.mjs";\nf();\n' > "$r/tests/consumer.test.mjs"
printf 'export const z = 1;\n' > "$r/tests/other.test.mjs"
for i in $(seq 1 610); do printf 'import { g } from "../lib/shared.mjs";\n' > "$r/many/f$i.mjs"; done
commit_base "$r"
_fan() { node -e "
import('$ROOT/scripts/ci-local/scoping.mjs').then(m=>{const s=m.makeScopeCtx({repo:'$r',baseRef:'main',from:'main',changed:['lib/core.mjs']});
const t=['tests/consumer.test.mjs','tests/other.test.mjs'];const r=m.impactedTests(s,t);console.log(JSON.stringify({sel:r.selected,widen:r.widen}))})"; }
R=$(_fan)
eq "fan-out: the direct importer's test is selected" '["tests/consumer.test.mjs"]' "$(printf '%s' "$R" | jq -c '.sel')"
eq "fan-out: a second-hop blow-up does not widen to the full run" '""' "$(printf '%s' "$R" | jq -c '.widen')"

# item 4 (REG-3): the built-in bash-3.2/GNU portability job runs only when CI targets macOS/Windows
r=$(blank); mkdir -p "$r/.github/workflows" "$r/scripts"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: echo lint
YML
printf '#!/usr/bin/env bash\necho hi\n' > "$r/scripts/x.sh"; commit_base "$r"
printf 'mapfile -t lines < /dev/null\n' >> "$r/scripts/x.sh"
P=$(plan "$r")
eq "REG-3: Linux-only CI: the portability job is skipped (a mapfile repo is not hard-blocked)" not-applicable "$(state "$P" portability:builtin)"
has "REG-3: the skip carries a note" "$(reason "$P" portability:builtin)" "Linux only"
run_ "$r"; eq "REG-3: Linux-only repo with mapfile passes the gate" 0 "$RC"
sed -i.bak 's/runs-on: ubuntu-latest/runs-on: ${{ matrix.os }}\n    strategy:\n      matrix:\n        os: [ubuntu-latest, macos-14]/' "$r/.github/workflows/ci.yml"; rm -f "$r/.github/workflows/ci.yml.bak"
P=$(plan "$r")
eq "REG-3: CI that targets macOS keeps the portability job" runnable "$(state "$P" portability:builtin)"
r=$(mkrepo no-ci); echo x >> "$r/$(git -C "$r" ls-files | head -1)"
P=$(plan "$r")
eq "REG-3: a repo with no CI definitions skips the portability job" not-applicable "$(state "$P" portability:builtin)"

# item 5 (REG-4): a failure under a major tool-version drift is DEFERRED, never FAIL
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  drift:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 6
      - run: exit 1
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
run_ "$r"
eq "REG-4: setup-node 6 vs the host: the failing job does not fail the gate (exit 0)" 0 "$RC"
has "REG-4: it is DEFERRED with the version-drift reason" "$OUT" "CI_LOCAL_DEFERRED: gha:ci:drift"
has "REG-4: reason names the drift" "$OUT" "version drift"
hasnt "REG-4: never a CI_LOCAL_FAIL" "$OUT" "CI_LOCAL_FAIL:"
HM=$(node -p 'process.versions.node.split(".")[0]')
sed -i.bak "s/node-version: 6/node-version: $HM/" "$r/.github/workflows/ci.yml"; rm -f "$r/.github/workflows/ci.yml.bak"; g "$r" add -A; g "$r" commit -q -m wf; echo y >> "$r/s.txt"
run_ "$r"; eq "REG-4: with no drift the same failing step is a real FAIL (exit 1)" 1 "$RC"

# item 6 (REG-5): slot-wait time does not count toward the job timeout; a real timeout is DEGRADED
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  one:
    runs-on: ubuntu-latest
    steps:
      - run: sleep 2
  two:
    runs-on: ubuntu-latest
    steps:
      - run: sleep 2
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
OUT=$(FORGE_CI_LOCAL_SLOTS=1 FORGE_CI_LOCAL_JOB_TIMEOUT=3 bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat --max-parallel 2 2>&1); RC=$?
eq "REG-5: the job that waited ~2s for a slot is not timed out by its wait (jobs take 2s, timeout 3s)" 0 "$RC"
hasnt "REG-5: no timeout reported" "$OUT" "timed out"

# item 7 + 8 + validate.md fences (V2 skip removed, V4.8 mode, DEGRADED_CHECKS name)
VAL="$ROOT/commands/work-on/build/validate.md"
STUB="$T/stubroot"; mkdir -p "$STUB/scripts/lib"; cp "$ROOT/scripts/lib/forge-resolve.sh" "$STUB/scripts/lib/"
cat > "$STUB/scripts/ci-local.sh" <<'STB'
#!/usr/bin/env bash
case "${STUB_CL:-fail}" in
  fail) echo "CI_LOCAL_FAIL: gha:ci:unit | step: unit | exit 1"; echo "CI_LOCAL_RESULT: FAIL jobs_run=1 jobs_failed=1"; exit 1 ;;
  degraded) echo "CI_LOCAL_RESULT: DEGRADED jobs_run=1 reason=job_timeout"; exit 2 ;;
  pass) echo "CI_LOCAL_DEFERRED: gha:ci:e2e | e2e | needs secrets"; echo "CI_LOCAL_RESULT: PASS jobs_run=1"; exit 0 ;;
esac
STB
chmod +x "$STUB/scripts/ci-local.sh"
_fence() { awk -v h="$1" '$0 ~ h {p=1} p && /^```bash$/ {f=1; next} f && /^```$/ {exit} f {print}' "$VAL"; }
_fence '^## Phase V4.8' > "$T/v48.sh"
mm=$(blank); echo s > "$mm/s.txt"; printf 'forge.yaml\n' > "$mm/.gitignore"; g "$mm" add -A; g "$mm" commit -q -m base
git -C "$mm" worktree add -q -b feat48 "$T/wt48" main >/dev/null 2>&1
_v48() { # _v48 <iter> -> runs the real V4.8 fence against the stub gate; output in $OUT
  sed -e "s|{WORKTREE_PATH}|$T/wt48|g" -e 's|{GH_REPO}|o/r|g' -e 's|{NUMBER}|1|g' -e 's|{PR_BASE}|main|g' -e 's|{BRANCH}|feat48|g' -e "s|^CL_ITER=0 |CL_ITER=$1 |" "$T/v48.sh" > "$T/v48.run.sh"
  OUT=$(FORGEDOCK_HOME="$STUB" FORGE_ROOT="$STUB" bash "$T/v48.run.sh" 2>&1); }
[ -s "$T/v48.sh" ] && ok || bad "V4.8 fence extracted"
STUB_CL=fail; export STUB_CL
_v48 0
has "mode: iteration 0 FAIL stays a FAIL so the fix loop runs" "$OUT" "CI_LOCAL_STATE: FAIL"
has "mode: iteration 0 FAIL sets GATE_PASSED false" "$OUT" "GATE_PASSED: false"
_v48 2
has "mode: default advisory - unfixable after 2 iterations is DEGRADED" "$OUT" "CI_LOCAL_STATE: DEGRADED"
has "mode: DEGRADED_CHECKS names ci-local and the failing job" "$OUT" "DEGRADED_CHECKS+=ci-local — unfixable after 2 fix iterations: gha:ci:unit"
hasnt "mode: advisory never sets GATE_PASSED false (no BUILD_BLOCKED)" "$OUT" "GATE_PASSED: false"
has "mode: the unresolved failure is surfaced for FORGE:BUILDER" "$OUT" "CI_LOCAL_UNRESOLVED: gha:ci:unit"
hasnt "REG-2: DEGRADED is never printed as SKIPPED_CHECKS" "$OUT" "SKIPPED_CHECKS+="
printf 'verification:\n  ci_local:\n    mode: blocking\n' > "$mm/forge.yaml"
_v48 2
has "mode: blocking (main checkout config) keeps FAIL after the fix iterations" "$OUT" "CI_LOCAL_STATE: FAIL"
has "mode: blocking sets GATE_PASSED false" "$OUT" "GATE_PASSED: false"
rm -f "$mm/forge.yaml"; printf 'verification:\n  ci_local:\n    mode: blocking\n' > "$T/wt48/forge.yaml"
_v48 2
has "mode: a PR-tree forge.yaml cannot flip the mode" "$OUT" "CI_LOCAL_STATE: DEGRADED"
rm -f "$T/wt48/forge.yaml"
STUB_CL=degraded; _v48 0
has "REG-2: a DEGRADED gate prints DEGRADED_CHECKS+=ci-local" "$OUT" "DEGRADED_CHECKS+=ci-local — job_timeout"
hasnt "REG-2: ...and not SKIPPED_CHECKS" "$OUT" "SKIPPED_CHECKS+="
STUB_CL=pass; _v48 0
has "a passing gate prints PASS and its deferred lines" "$OUT" "CI_LOCAL_DEFERRED: gha:ci:e2e"
STUB_CL=fail; unset STUB_CL

# item 1: V2 runs the configured test command even when ci-local.sh resolves (a failing suite fails V2)
{ for fn in degrade_check run_verification_command apply_known_slow_filter run_classified_test; do sed -n "/^${fn}() {/,/^}/p" "$VAL"; done; } > "$T/v2fns.sh"
_fence '^### Test commands: classified runs' | sed '/^cd {WORKTREE_PATH}$/d' > "$T/v2.sh"
mkdir -p "$T/wt-v2"; printf 'verification:\n  commands:\n    python:\n      test: "echo suite-ran; exit 3"\n' > "$T/wt-v2/forge.yaml"
git -C "$T/wt-v2" init -q >/dev/null 2>&1
OUT=$(cd "$T/wt-v2" && DEGRADED_CHECKS="" FORGEDOCK_HOME="$STUB" bash -c ". '$T/v2fns.sh'; . '$T/v2.sh'" 2>&1)
has "item 1: the configured test command runs although ci-local.sh resolves" "$OUT" "suite-ran"
has "item 1: its failure fails V2 (TEST_FAILED=1)" "$OUT" "TEST_FAILED=1"
hasnt "item 1: no 'skipped: change-scoped local CI gate' shortcut" "$OUT" "covers it"

# item 9 (REG-6): one invocation is capped below the Bash tool limit; beyond it the run is a partial DEGRADED
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  hang:
    runs-on: ubuntu-latest
    steps:
      - run: sleep 30
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
OUT=$(FORGE_CI_LOCAL_MAX_INVOCATION_SECONDS=2 FORGE_CI_LOCAL_JOB_TIMEOUT=600 bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat --budget-minutes 30 2>&1); RC=$?
eq "REG-6: a 30 minute budget is clamped to the invocation cap: partial run is DEGRADED (exit 2)" 2 "$RC"
has "REG-6: the cap is named" "$OUT" "reason=budget_capped_at_invocation_limit"
_cap=$(grep -o 'MAX_INVOCATION_SECONDS) || [0-9]*' "$DIR/ci-local/run.mjs" | grep -o '[0-9]*$')
[ "${_cap:-9999}" -le 540 ] && ok || bad "REG-6: default invocation cap must be <= 540 s (got '$_cap')"
has "REG-6: the V4.8 block passes a <= 9 minute budget" "$(cat "$T/v48.sh")" "--budget-minutes 9"

# item 11 (SEC-4): the working-directory guard is a path-segment check
_in() { node -e "import('$ROOT/scripts/ci-local/run.mjs').then(m=>console.log(m.insideRepo(process.argv[1],process.argv[2])))" "$1" "$2"; }
eq "SEC-4: ../r6-sibling is outside r6" false "$(_in /tmp/x/r6 /tmp/x/r6/../r6-sibling)"
eq "SEC-4: a plain sibling prefix is outside" false "$(_in /tmp/x/r6 /tmp/x/r6-sibling/sub)"
eq "SEC-4: a nested directory is inside" true "$(_in /tmp/x/r6 /tmp/x/r6/pkg/a)"
eq "SEC-4: the root itself is inside" true "$(_in /tmp/x/r6 /tmp/x/r6)"
eq "SEC-4: parent traversal is outside" false "$(_in /tmp/x/r6 /tmp/x/r6/../other)"

# item 12 (SEC-5): github.* expressions go through the environment, never into the script text
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  inj:
    runs-on: ubuntu-latest
    steps:
      - run: |
          echo "branch=${{ github.head_ref }}" > "$RUNNER_TEMP/out.txt"
          test "$(cat "$RUNNER_TEMP/out.txt")" = 'branch=feat/x";touch PWNED;"' || { echo "value mangled"; exit 1; }
YML
echo s > "$r/s.txt"; commit_base "$r"; g "$r" checkout -q -b 'feat/x";touch PWNED;"' 2>/dev/null; echo x >> "$r/s.txt"
P=$(bash "$S" plan --repo "$r" --base main --base-branch main --head-branch 'feat/x";touch PWNED;"' --json --no-cache 2>/dev/null)
CMD=$(step_field "$P" gha:ci:inj 0 '.command')
hasnt "SEC-5: the branch name is not substituted into the script text" "$CMD" "PWNED"
has "SEC-5: the script reads it from the environment" "$CMD" 'FORGE_CI_EXPR_1'
OUT=$(bash "$S" run --repo "$r" --base main --base-branch main --head-branch 'feat/x";touch PWNED;"' 2>&1); RC=$?
eq "SEC-5: a hostile head ref reaches the script as data (value intact, exit 0)" 0 "$RC"
[ ! -e "$r/PWNED" ] && ok || bad "SEC-5: injected command executed"

# item 13 (SEC-6): CircleCI secondary containers never use host networking
r=$(blank); mkdir -p "$r/.circleci"
cat > "$r/.circleci/config.yml" <<'YML'
version: 2.1
jobs:
  test:
    docker:
      - image: cimg/base:stable
      - image: cimg/postgres:16.1
        ports: ["54331:5432"]
        environment:
          POSTGRES_PASSWORD: example
    steps:
      - run: echo with-db
workflows:
  main:
    jobs:
      - test
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
: > "$FAKE_DOCKER_LOG"
OUT=$(PATH="$T/bin:$PATH" bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat 2>&1); RC=$?
LOG=$(cat "$FAKE_DOCKER_LOG")
eq "SEC-6: the circleci service job runs" 0 "$RC"
hasnt "SEC-6: no --network host" "$LOG" "--network host"
has "SEC-6: a per-job docker network is created" "$(grep '^network create' <<<"$LOG")" "forge-ci-net-"
has "SEC-6: the container joins it" "$LOG" "--network forge-ci-net-"
has "SEC-6: only the declared/default port is published, on 127.0.0.1" "$LOG" "-p 127.0.0.1:54331:5432"
has "SEC-6: the network is removed afterwards" "$LOG" "network rm forge-ci-net-"

# item 14: task-runner checks are a fallback ONLY for repos with no CI definitions
r=$(blank); mkdir -p "$r/.github/workflows" "$r/docs"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on:
  pull_request:
    paths: ["src/**"]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo build
YML
printf 'test:\n\techo full-suite\n' > "$r/Makefile"; printf '{ "name": "x", "scripts": { "test": "echo full" } }\n' > "$r/package.json"
echo doc > "$r/docs/a.md"; mkdir -p "$r/src"; echo 1 > "$r/src/a.txt"; commit_base "$r"; echo more >> "$r/docs/a.md"
P=$(plan "$r")
eq "item 14: CI exists but no job applies: no task-runner fallback" 0 "$(printf '%s' "$P" | jq '[.jobs[] | select(.source == "task-runners")] | length')"
eq "item 14: no_applicable_jobs is recorded" true "$(printf '%s' "$P" | jq '.no_applicable_jobs')"
run_ "$r"
eq "item 14: the run executes nothing and passes" 0 "$RC"
has "item 14: the run records no_applicable_jobs" "$OUT" "no_applicable_jobs"
hasnt "item 14: no suite ran" "$OUT" "full-suite"
r=$(mkrepo no-ci); f=$(git -C "$r" ls-files | head -1); echo x >> "$r/$f"
P=$(plan "$r"); eq "item 14: a repo with no CI definitions keeps the task-runner fallback (unchanged)" false "$(printf '%s' "$P" | jq '.no_applicable_jobs')"

# item 15: matrix include semantics (extend matching combos, add non-matching ones)
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  m:
    runs-on: ${{ matrix.os }}
    strategy:
      matrix:
        os: [ubuntu-latest, macos-14]
        node: [18, 20]
        include:
          - os: ubuntu-latest
            node: 20
            extra: yes
          - os: ubuntu-latest
            node: 22
    steps:
      - run: echo ${{ matrix.node }}-${{ matrix.extra }}
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
_mx() { node -e "
import('$ROOT/scripts/ci-local/adapters/github-actions.mjs').then(m=>{console.log(JSON.stringify(m.expandMatrix(JSON.parse(process.argv[1]),{})))})" "$1"; }
MX=$(_mx '{"os":["a","b"],"node":[18,20],"include":[{"os":"a","node":20,"extra":"y"},{"os":"a","node":22}]}')
eq "item 15: 4 base combos + 1 non-matching include = 5, matched include extends (no duplicate)" 5 "$(printf '%s' "$MX" | jq 'length')"
eq "item 15: the matching include extended exactly one combo" 1 "$(printf '%s' "$MX" | jq '[.[] | select(.extra == "y")] | length')"
eq "item 15: the non-matching include added a new combo" 1 "$(printf '%s' "$MX" | jq '[.[] | select(.node == 22)] | length')"
MX=$(_mx '{"os":["a","b"],"include":[{"color":"green"}]}')
eq "item 15: an include naming no axis extends every combo" 2 "$(printf '%s' "$MX" | jq '[.[] | select(.color == "green")] | length')"
eq "item 15: ...without adding combos" 2 "$(printf '%s' "$MX" | jq 'length')"
MX=$(_mx '{"include":[{"a":1},{"a":2}]}')
eq "item 15: an include-only matrix yields one combo per entry" 2 "$(printf '%s' "$MX" | jq 'length')"


# ------------------------------------------------------------------------------------------------ forge#4040 review fixes
# FIX-1: widening is per changed source file (a changed test file or another selecting file must not hide an unreached one)
r=$(blank); mkdir -p "$r/app" "$r/tests" "$r/lib"
echo 'X = 1' > "$r/app/db.py"; echo 'Y = 1' > "$r/lib/zz.py"
printf 'from app import db\n\ndef test_a():\n    assert db.X\n' > "$r/tests/test_user.py"
printf 'from lib import zz\n\ndef test_b():\n    assert zz.Y\n' > "$r/tests/test_numbers.py"
printf 'def test_other():\n    assert True\n' > "$r/tests/test_other.py"
commit_base "$r"; echo '# c' >> "$r/app/db.py"; echo '# c' >> "$r/lib/zz.py"; echo '# t' >> "$r/tests/test_other.py"
_imp2() { node -e "
import('$ROOT/scripts/ci-local/scoping.mjs').then(m=>{const c=process.argv.slice(1);const s=m.makeScopeCtx({repo:'$r',baseRef:'main',from:'main',changed:c});
const t=['tests/test_user.py','tests/test_numbers.py','tests/test_other.py'];const r=m.impactedTests(s,t);console.log(JSON.stringify({sel:r.selected,widen:r.widen}))})" "$@"; }
R=$(_imp2 tests/test_other.py lib/zz.py)
has "FIX-1: changed test file + lib/zz.py imported by a differently named test: that test runs" "$(printf '%s' "$R" | jq -c '.sel')" "tests/test_numbers.py"
R=$(_imp2 tests/test_other.py app/db.py lib/zz.py)
eq "FIX-1: every changed source file reaches a test: narrowed, no widening" "" "$(printf '%s' "$R" | jq -r '.widen')"
echo 'W = 1' > "$r/lib/unref.py"
R=$(_imp2 tests/test_other.py app/db.py lib/unref.py)
has "FIX-1: one unreached source file widens the job even though others select tests" "$(printf '%s' "$R" | jq -r '.widen')" "lib/unref.py"
eq "FIX-1: ...to the full test set" 3 "$(printf '%s' "$R" | jq '.sel | length')"

# FIX-2: no expression is substituted into script text, direct or through env
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
env:
  WF_REF: ${{ github.head_ref }}
jobs:
  inj:
    runs-on: ubuntu-latest
    env:
      JOB_REF: ${{ github.head_ref }}
    steps:
      - env:
          STEP_REF: ${{ github.head_ref }}
        run: |
          echo "direct=${{ github.head_ref }}" > "$RUNNER_TEMP/d.txt"
          echo "wf=${{ env.WF_REF }}" > "$RUNNER_TEMP/w.txt"
          echo "job=${{ env.JOB_REF }}" > "$RUNNER_TEMP/j.txt"
          echo 'single='${{ env.STEP_REF }}'' > "$RUNNER_TEMP/s.txt"
          echo ${{ env.STEP_REF }} > "$RUNNER_TEMP/b.txt"
          for f in d w j s b; do grep -q 'PWNED' "$RUNNER_TEMP/$f.txt" || { echo "value lost in $f"; exit 1; }; done
YML
echo s > "$r/s.txt"; commit_base "$r"
HB='x$(touch${IFS}PWNED)'
git -C "$r" checkout -q -b 'hostile' 2>/dev/null; echo x >> "$r/s.txt"
P=$(bash "$S" plan --repo "$r" --base main --base-branch main --head-branch "$HB" --json --no-cache 2>/dev/null)
CMD=$(step_field "$P" gha:ci:inj 0 '.command')
hasnt "FIX-2: no payload text in the script (direct or via env.X)" "$CMD" 'touch'
has "FIX-2: indirect env.X is a quoted variable reference" "$CMD" '"${FORGE_CI_EXPR_'
OUT=$(cd "$r" && bash "$S" run --repo "$r" --base main --base-branch main --head-branch "$HB" 2>&1); RC=$?
eq "FIX-2: direct and indirect hostile head ref reach the script as data (exit 0)" 0 "$RC" || echo "$OUT" | head -20
[ ! -e "$r/PWNED" ] && ok || bad "FIX-2: injected command executed"
[ ! -e "$(pwd)/PWNED" ] && ok || { bad "FIX-2: injected command executed in cwd"; rm -f "$(pwd)/PWNED"; }

# FIX-3: an unknown-port secondary container is DEFERRED, not run unreachable
r=$(blank); mkdir -p "$r/.circleci"
cat > "$r/.circleci/config.yml" <<'YML'
version: 2.1
jobs:
  test:
    docker:
      - image: cimg/base:stable
      - image: example/custom-service:1.2
    steps:
      - run: echo with-custom
workflows:
  main:
    jobs:
      - test
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
P=$(plan "$r")
eq "FIX-3: unknown service ports: job is deferred" deferred "$(state "$P" circleci:main:test)"
has "FIX-3: the reason names the cause" "$(reason "$P" circleci:main:test)" "unknown service ports"
: > "$FAKE_DOCKER_LOG"
OUT=$(PATH="$T/bin:$PATH" bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat 2>&1); RC=$?
eq "FIX-3: the run passes with the job deferred" 0 "$RC"
hasnt "FIX-3: no container was started" "$(cat "$FAKE_DOCKER_LOG")" "run -d"

# ------------------------------------------------------------------------------------------------ forge#4057: concurrency
# SEC-3 universe: a single-test step is judged against the repo-wide tests, not the one test it runs
r=$(blank); mkdir -p "$r/scripts"
echo 'echo a' > "$r/scripts/a.sh"; echo 'bash scripts/a.sh' > "$r/scripts/a.test.sh"
echo 'echo x' > "$r/scripts/x.test.sh"; echo 'echo z' > "$r/scripts/zz.sh"
commit_base "$r"
_scope() { # _scope <command> <changed files...>
  node -e "
import('$ROOT/scripts/ci-local/scoping.mjs').then(m=>{const [cmd,...c]=process.argv.slice(1);const s=m.makeScopeCtx({repo:'$r',baseRef:'main',from:'main',changed:c});
const r=m.scopeCommand(cmd,'',s);console.log(JSON.stringify({action:r.action,widen:r.widen_reason||''}))})" "$@"; }
echo '# c' >> "$r/scripts/a.sh"
R=$(_scope 'bash scripts/x.test.sh' scripts/a.sh)
eq "4057: an unrelated x.test.sh is skipped when a.sh has a sibling a.test.sh" skip "$(printf '%s' "$R" | jq -r '.action')"  # edge_e2_unrelated_test_skipped
R=$(_scope 'bash scripts/a.test.sh' scripts/a.sh)
eq "4057: the sibling a.test.sh still runs" run "$(printf '%s' "$R" | jq -r '.action')"
echo '# c' >> "$r/scripts/zz.sh"
R=$(_scope 'bash scripts/x.test.sh' scripts/zz.sh)
has "4057: SEC-3 widen still fires when a changed source reaches no test anywhere" "$(printf '%s' "$R" | jq -r '.widen')" "empty-selection"  # edge_e1_sec3_widen_still_fires
eq "4057: ...and the step runs" run "$(printf '%s' "$R" | jq -r '.action')"
R=$(_scope 'bash scripts/x.test.sh' scripts/a.sh scripts/zz.sh)
has "4057: one unreached source file among several still widens a single-test step" "$(printf '%s' "$R" | jq -r '.widen')" "scripts/zz.sh"
# SEC-3 universe is per ecosystem: a test in another language never covers a changed source (polyglot under-block)
r=$(blank); mkdir -p "$r/pkg" "$r/tests"
echo 'def f(): return 1' > "$r/pkg/utils.py"; echo 'def test_core(): assert True' > "$r/tests/test_core.py"
echo 'test("u", () => {})' > "$r/tests/utils.test.ts"
commit_base "$r"
echo '# c' >> "$r/pkg/utils.py"
R=$(_scope 'pytest tests/test_core.py' pkg/utils.py)
eq "SEC-3 ecosystem: a pytest step is not skipped because an unrelated .ts test matches the changed .py" run "$(printf '%s' "$R" | jq -r '.action')"
has "SEC-3 ecosystem: ...it widens and names the unreached source" "$(printf '%s' "$R" | jq -r '.widen')" "pkg/utils.py"
R=$(_scope 'pytest' pkg/utils.py)
eq "SEC-3 ecosystem: a bare pytest runner step widens too" run "$(printf '%s' "$R" | jq -r '.action')"
R=$(_scope 'python3 tests/test_core.py' pkg/utils.py)
eq "SEC-3 ecosystem: a single python test step widens (no py test reaches the change)" run "$(printf '%s' "$R" | jq -r '.action')"
# DRR-1: a single-language change never widens another ecosystem's runner step (it skips/narrows as at a0d45ae)
r=$(blank); mkdir -p "$r/pkg" "$r/tests"
echo 'def f(): return 1' > "$r/pkg/utils.py"; printf 'from pkg import utils\ndef test_core(): assert utils.f()\n' > "$r/tests/test_core.py"
echo 'import test from "node:test"; test("a", () => {})' > "$r/tests/a.test.mjs"
commit_base "$r"
echo '# c' >> "$r/pkg/utils.py"
R=$(_scope 'node --test tests/a.test.mjs' pkg/utils.py)
eq "DRR-1: a node step is not widened by a Python-only change" skip "$(printf '%s' "$R" | jq -r '.action')"
eq "DRR-1: ...and carries no widen reason" "" "$(printf '%s' "$R" | jq -r '.widen')"
R=$(_scope 'pytest tests/test_core.py' pkg/utils.py)
eq "DRR-1: the pytest step still runs the reaching test" run "$(printf '%s' "$R" | jq -r '.action')"
eq "DRR-1: ...scoped, not widened" "" "$(printf '%s' "$R" | jq -r '.widen')"

# FIFO slots (tickets), dead-owner reaping, deadline while queued
_slot() { FORGE_CI_LOCAL_HOME="$SLOT_HOME" FORGE_CI_LOCAL_SLOTS=1 node --input-type=module -e "
import('$ROOT/scripts/ci-local/run.mjs').then(async (m) => {
  const [id, hold, budget] = process.argv.slice(1).map(Number);
  const t0 = Date.now();
  const rel = await m.acquireSlot('t' + id, t0 + budget);
  if (!rel) { console.log('timeout ' + id); return; }
  console.log('acq ' + id + (process.env.SLOT_SHOW_WAIT === '1' ? ' wait=' + (Date.now() - t0) : '')); await new Promise((r) => setTimeout(r, hold)); rel();
})" "$@"; }
SLOT_HOME="$T/fifo-home"; mkdir -p "$SLOT_HOME"; LOG="$T/fifo.log"; : > "$LOG"
# hold (1500ms) exceeds the cumulative spawn spacing (3 x 0.3s), so invocations 2-4 all queue behind invocation 1
for i in 1 2 3 4; do SLOT_SHOW_WAIT=1 _slot "$i" 1500 30000 >> "$LOG" 2>&1 & sleep 0.3; done; wait
eq "4057: 4 invocations, 1 slot: acquired strictly in ticket order, none starved" "acq 1 acq 2 acq 3 acq 4" "$(sed 's/ wait=.*//' "$LOG" | tr '\n' ' ' | sed 's/ $//')"  # edge_e4_fifo_order
W1=$(sed -n 's/^acq 1 wait=//p' "$LOG")
case "$W1" in ''|*[!0-9]*) bad "4059: invocation 1 wait not recorded ('$W1')" ;; *) [ "$W1" -lt 500 ] && ok || bad "4059: invocation 1 acquired immediately (wait ${W1}ms, want < 500)" ;; esac
for i in 2 3 4; do  # edge_e2_queued_waits
  Wi=$(sed -n "s/^acq $i wait=//p" "$LOG")
  case "$Wi" in ''|*[!0-9]*) bad "4059: invocation $i wait not recorded ('$Wi')" ;; *) [ "$Wi" -ge 500 ] && ok || bad "4059: invocation $i queued behind the holder (wait ${Wi}ms, want >= 500)" ;; esac
done
eq "4057: no ticket is left behind" 0 "$(ls "$SLOT_HOME/ci-local.lock/queue" | wc -l | tr -d ' ')"
SLOT_HOME="$T/fifo-home2"; mkdir -p "$SLOT_HOME/ci-local.lock/slot-0" "$SLOT_HOME/ci-local.lock/queue"
( : ) & DEAD=$!; wait "$DEAD" 2>/dev/null
printf '%s 1 ghost\n' "$DEAD" > "$SLOT_HOME/ci-local.lock/slot-0/owner"
: > "$SLOT_HOME/ci-local.lock/queue/00000000000001-000001-$DEAD-abcdef"
eq "4057: a dead slot owner and a dead earlier ticket are reaped, the queue is not blocked" "acq 9" "$(_slot 9 0 5000)"  # edge_e3_dead_owner_reaped
eq "4057: no ticket left after a reaped acquire" 0 "$(ls "$SLOT_HOME/ci-local.lock/queue" | wc -l | tr -d ' ')"
mkdir -p "$SLOT_HOME/ci-local.lock/slot-0"; printf '%s %s000 live\n' "$$" "$(date +%s)" > "$SLOT_HOME/ci-local.lock/slot-0/owner"
eq "4057: the deadline while queued returns no slot" "timeout 8" "$(_slot 8 0 700)"  # edge_e6_deadline_ticket_removed
eq "4057: ...and removes its ticket (no leak)" 0 "$(ls "$SLOT_HOME/ci-local.lock/queue" | wc -l | tr -d ' ')"

# single-flight dedup: identical check in two jobs runs once; a different env must not dedup
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo x >> counter.txt; sleep 1
  b:
    runs-on: ubuntu-latest
    steps:
      - run: echo x >> counter.txt; sleep 1
  c:
    runs-on: ubuntu-latest
    env:
      VARIANT: "1"
    steps:
      - run: echo x >> counter.txt; sleep 1
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
OUT=$(FORGE_CI_LOCAL_NO_CACHE=1 bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat 2>&1); RC=$?
eq "4057: dedup run passes" 0 "$RC"
eq "4057: identical step ran once, the different-env step ran too (2 executions of 3 jobs)" 2 "$(wc -l < "$r/counter.txt" | tr -d ' ')"  # edge_e8_different_env_not_deduped
has "4057: the duplicate job reports dedup" "$OUT" "dedup=1"
has "4057: the result line carries the dedup count and wait_ms" "$OUT" "wait_ms="
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo y >> fail.txt; sleep 1; exit 3
  b:
    runs-on: ubuntu-latest
    steps:
      - run: echo y >> fail.txt; sleep 1; exit 3
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
OUT=$(FORGE_CI_LOCAL_NO_CACHE=1 bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat 2>&1); RC=$?
eq "4057: a failing check shared by two jobs fails the gate" 1 "$RC"
eq "4057: ...and was executed once, not re-run by the duplicate" 1 "$(wc -l < "$r/fail.txt" | tr -d ' ')"  # edge_e5_failure_shared_once
eq "4057: ...both jobs report the failure" 2 "$(printf '%s\n' "$OUT" | grep -c '^CI_LOCAL_JOB: fail ')"

# forge#4060: jobs with the same command but different service containers must not share a dedup result or a cached pass
mksvc() { # $1 = repo, $2 = image of job b's postgres, $3 = job c's second-service ordering flag
  mkdir -p "$1/.github/workflows"
  cat > "$1/.github/workflows/ci.yml" <<YML
on: pull_request
jobs:
  a:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:14
    steps:
      - run: echo x >> counter.txt; sleep 1
  b:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: $2
    steps:
      - run: echo x >> counter.txt; sleep 1
YML
}
r=$(blank); mksvc "$r" postgres:16
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
: > "$FAKE_DOCKER_LOG"
OUT=$(PATH="$T/bin:$PATH" FORGE_CI_LOCAL_NO_CACHE=1 bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat 2>&1); RC=$?
eq "4060: different-services run passes" 0 "$RC"
eq "4060: same command with different services ran in both jobs, no shared flight result" 2 "$(wc -l < "$r/counter.txt" | tr -d ' ')"  # edge_e4_different_services_not_deduped
hasnt "4060: no job reports dedup" "$OUT" "dedup=1"
r=$(blank); mksvc "$r" postgres:14
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
OUT=$(PATH="$T/bin:$PATH" FORGE_CI_LOCAL_NO_CACHE=1 bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat 2>&1); RC=$?
eq "4060: identical services still dedup (one execution)" 1 "$(wc -l < "$r/counter.txt" | tr -d ' ')"
has "4060: the identical-services duplicate reports dedup" "$OUT" "dedup=1"
# persisted cache: a pass for services X is not a hit for services Y
r=$(blank); mksvc "$r" postgres:16
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
OUT=$(PATH="$T/bin:$PATH" FORGE_CI_LOCAL_NO_CACHE=0 FORGE_CI_LOCAL_SLOTS=2 bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat --max-parallel 1 2>&1)
eq "4060: persisted cache is not shared across different service sets" 2 "$(wc -l < "$r/counter.txt" | tr -d ' ')"  # edge_e5_cache_not_shared

# wait_ms is reported apart from duration; cached jobs wait for nothing; cheap jobs go first once durations are known
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on: pull_request
jobs:
  big:
    runs-on: ubuntu-latest
    steps:
      - run: sleep 1.5 # ord-big
  small:
    runs-on: ubuntu-latest
    steps:
      - run: echo ord-small
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
OUT=$(FORGE_CI_LOCAL_NO_CACHE=0 FORGE_CI_LOCAL_SLOTS=1 bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat --max-parallel 2 2>&1); RC=$?
eq "4057: wait run passes" 0 "$RC"
WM=$(printf '%s\n' "$OUT" | sed -n 's/^CI_LOCAL_RESULT:.* wait_ms=\([0-9]*\).*/\1/p')
[ "${WM:-0}" -ge 500 ] && ok || bad "4057: one job queued for the single slot, so wait_ms is reported (got '${WM:-}')" "$OUT"
has "4057: job lines carry wait=" "$OUT" " wait="
OUT=$(FORGE_CI_LOCAL_NO_CACHE=0 FORGE_CI_LOCAL_SLOTS=1 bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat --max-parallel 2 2>&1)
has "4057: a fully cached job waits for no slot (wait=0.0s)" "$OUT" "cached=1 wait=0.0s"  # edge_e7_cached_job_no_wait
OUT=$(FORGE_CI_LOCAL_NO_CACHE=1 FORGE_CI_LOCAL_SLOTS=1 bash "$S" run --repo "$r" --base main --base-branch main --head-branch feat --max-parallel 1 2>&1)
FIRST=$(printf '%s\n' "$OUT" | grep '^CI_LOCAL_JOB: pass' | head -n 1)
has "4057: the cheapest known job runs first (small before big)" "$FIRST" "gha:ci:small"
FORGE_TELEMETRY=off bash -c 'grep -q "wait_ms" "$0"' "$S" && ok || bad "4057: ci-local.sh forwards wait_ms to telemetry"

# 6049: a workflow that only runs on a push to the release branch is a gate with --release-branch, not without it
r=$(blank rel); mkdir -p "$r/.github/workflows"
printf 'name: Release\non:\n  push:\n    branches: [main]\njobs:\n  fmt:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo fmt-check\n' > "$r/.github/workflows/release.yml"
commit_base "$r"; echo x > "$r/a.txt"
P=$(plan "$r" --base-branch dev --files "a.txt" | jq -c .)
eq "release-only push workflow is not a lane gate without --release-branch" not-applicable "$(state "$P" gha:release)"
P=$(plan "$r" --base-branch dev --files "a.txt" --release-branch main | jq -c .)
eq "release-only push workflow is a gate with --release-branch" runnable "$(state "$P" gha:release:fmt)"
P=$(plan "$r" --base-branch dev --files "a.txt" --release-branch other | jq -c .)
eq "a different release branch does not select it" not-applicable "$(state "$P" gha:release)"

# ------------------------------------------------------------------------------------------------ merge_group base_ref env (#6366)
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
on:
  pull_request:
  merge_group:
env:
  CI_BASE_REF: ${{ github.base_ref || github.event.merge_group.base_ref }}
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: test "$CI_BASE_REF" = main
  odd:
    runs-on: ubuntu-latest
    env:
      T: ${{ github.event.pull_request.bogus }}
    steps:
      - run: "true"
  act:
    runs-on: ubuntu-latest
    env:
      A: ${{ github.event.action }}
    steps:
      - run: "true"
  num:
    runs-on: ubuntu-latest
    if: github.event.number > 0
    steps:
      - run: "true"
  iss:
    runs-on: ubuntu-latest
    env:
      I: ${{ github.event.issue.number || github.event.inputs.x }}
    steps:
      - run: "true"
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
P=$(plan "$r")
eq "merge_group base_ref env maps jobs" runnable "$(state "$P" gha:ci:lint)"
eq "unknown pull_request subpath still defers" deferred "$(state "$P" gha:ci:odd)"
eq "github.event.action (on pull_request events, unknown locally) defers (#6417)" deferred "$(state "$P" gha:ci:act)"
eq "github.event.number in if: defers (#6417)" deferred "$(state "$P" gha:ci:num)"
eq "other-event roots (issue, inputs) still read as null" runnable "$(state "$P" gha:ci:iss)"
run_ "$r"
eq "CI_BASE_REF takes the lane base" 0 "$RC"

# #6565: a failing job with an un-run setup step (python pip install; node install with node_modules present) names the gap
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
name: ci
on: [pull_request]
jobs:
  spec:
    name: Spec marker
    runs-on: ubuntu-latest
    steps:
      - run: python3 -m pip install --user libcst
      - run: exit 1
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
run_ "$r"
eq "python job missing its pip install step fails" 1 "$RC"
has "python setup gap is named" "$OUT" "CI_LOCAL_SETUP_GAP: gha:ci:spec | step 1 | python3 -m pip install --user libcst"
r=$(blank); mkdir -p "$r/.github/workflows" "$r/node_modules"
cat > "$r/.github/workflows/ci.yml" <<'YML'
name: ci
on: [pull_request]
jobs:
  tool:
    name: Tool
    runs-on: ubuntu-latest
    steps:
      - run: npm install
      - run: "echo 'Error: Cannot find module ts-morph' >&2; exit 1"
YML
echo s > "$r/s.txt"; echo x > "$r/node_modules/.keep"; printf 'node_modules\n' > "$r/.gitignore"; commit_base "$r"; echo x >> "$r/s.txt"
run_ "$r"
eq "node job missing its install fails" 1 "$RC"
has "node setup gap is named" "$OUT" "CI_LOCAL_SETUP_GAP: gha:ci:tool | step 1 | npm install"
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
name: ci
on: [pull_request]
jobs:
  real:
    name: Real
    runs-on: ubuntu-latest
    steps:
      - run: python3 -m pip install --user libcst
      - run: "echo 'AssertionError: boom' >&2; exit 1"
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
run_ "$r"
hasnt "a real assertion failure emits no setup gap" "$OUT" "CI_LOCAL_SETUP_GAP"

# ------------------------------------------------------------------------------------------------ #6644 setup installs
PARSE=$(node --input-type=module -e '
import { parseSetupInstall as p } from "'"$DIR"'/ci-local/adapters/common.mjs";
const show = (c) => { const r = p(c); console.log(r === null ? "null" : r.skip ? "skip:" + r.skip : r.line); };
for (const c of ["python3 -m pip install --user libcst==1.1.0", "npm install --prefix \"$RUNNER_TEMP/t\" ts-morph@23.0.0", "go install golang.org/x/tools/cmd/goimports@v0.20.0", "cargo install --locked ripgrep",
  "pip install libcst && curl x | sh", "pip install git+https://github.com/a/b", "pip install -r requirements.txt", "pip install $(cat pkgs)", "go install example.com/x", "apt-get install jq", "npm ci", "pip install --index-url http://evil/ pkg", "echo hi"]) show(c);')
eq "setup install scanner (allowlist, safe forms, negatives)" "pip install libcst==1.1.0
npm install ts-morph@23.0.0
go install golang.org/x/tools/cmd/goimports@v0.20.0
cargo install ripgrep
skip:shell expansion, pipe or redirect
skip:not a registry spec: git+https://github.com/a/b
skip:flag not allowed: -r
skip:shell expansion, pipe or redirect
skip:go install needs a pinned @version
null
null
skip:flag not allowed: --index-url
null" "$PARSE"
r=$(blank); mkdir -p "$r/.github/workflows"
cat > "$r/.github/workflows/ci.yml" <<'YML'
name: ci
on: [pull_request]
jobs:
  real:
    name: Real
    runs-on: ubuntu-latest
    steps:
      - name: Install libcst
        run: python3 -m pip install libcst
      - run: "echo 'AssertionError: boom' >&2; exit 1"
YML
echo s > "$r/s.txt"; commit_base "$r"; echo x >> "$r/s.txt"
printf '{"hash":"h1","lines":["pip install libcst"],"env":{"PATH":"%s/provided-bin"}}' "$T" > "$T/provided.json"
FORGE_CI_LOCAL_SETUP_PROVIDED="$T/provided.json" run_ "$r"
has "a provided setup install is logged" "$OUT" "CI_LOCAL_SETUP_PROVIDED: gha:ci:real | Install libcst | pip install libcst"
hasnt "a provided setup install is not a setup gap" "$OUT" "CI_LOCAL_SETUP_GAP"
run_ "$r"
hasnt "nothing provided: no provided line" "$OUT" "CI_LOCAL_SETUP_PROVIDED"

echo "ci-local.test.sh: $pass passed, $fail failed"
[ "$fail" -eq 0 ]

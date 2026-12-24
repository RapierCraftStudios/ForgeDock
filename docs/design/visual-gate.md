# Visual gate at `review-pr-staging` (forge#5330, forge#5369)

Opt-in per repo through forge.yaml `design.routes` (see [`docs/CONFIG.md`](../CONFIG.md) `design`). With `design.routes` unset the gate is skipped and the review behaves as before. This is Phase 1I of `commands/review-pr-staging.md`. It is the same gate the lane precheck runs (`bin/lean/design-gate.mjs` `visualGate`); `scripts/visual-gate.mjs` is a thin CLI over it, so there is one implementation.

## Procedure

1. List the bundle's routes. `git diff --name-only origin/$DEFAULT_BRANCH...origin/$STAGING_BRANCH > "$FILES"`, then `node "$FORGE_ROOT/scripts/visual-gate.mjs" --list --files-file "$FILES" --root .`. The JSON names every new or changed user-visible route (`design.routes` minus `design.exclude`) and the `viewports` (default 390 and 1440). No routes: `Visual gate: PASS (no routes)`.
2. Resolve each route's spec. Find the issue that added it (the merged PR's `Closes #N`); it has a spec when a non-draft `FORGE:DESIGN_SPEC` comment or the `design.spec_label` label (default `design:approved`) exists. Write `{"<route>": true|false}` to `$SPECS`.
3. Render and critique. Render each route at every viewport with the Playwright MCP (read-only; `design.directions_param` selects a variant), save screenshots as `$RUNTMP/visual/<route>-<width>.png`, and run the `design-render-critique-loop` skill against the route's spec, one iteration, for the verdict `PASS`, `ITERATE` or `BUDGET-EXHAUSTED`. Write `{"<route>": {"screenshots": [...], "verdict": "..."}}` to `$EVIDENCE`. With no browser, record that and leave the route out: with `design.require_visual_check: true` the missing evidence is a finding. A review reports, it never edits the page.
4. Judge. `node "$FORGE_ROOT/scripts/visual-gate.mjs" --files-file "$FILES" --root . --specs-json "$SPECS" --evidence "$EVIDENCE" --comment` prints the `FORGE:VISUAL_GATE` comment (route, file, screenshot paths, critique verdict, findings); post it on the staging PR. Exit codes: `0` PASS, ADVISORY or SKIP; `1` FAIL.

## Lane merge (#6952)

With `design.require_visual_check: true` the lane precheck (`designFailures`) also refuses to hand off while a changed, non-generated route has no screenshot at every `design.viewports` width. Evidence is `result.page_gate.screenshots` plus the engine capture (`pages.capture`); an entry must be an http(s) link or an existing image path (`isShotRef`), so a `## Visual check` of "not rendered" or "screenshots owed" never counts. The row is `visual_screenshots_missing` under `conformance.unimplemented`, whatever `design.gate` is, and a remote lane with no capture gets no exemption (unlike the page gate, #5729): capture on a render-capable host (`pages.capture`) or the lane stops before merge. The park comment on the issue then says why no screenshot could be taken, names the lane branch, and lists the two ways to unblock it (`visualParkNote`, #6995). The capture covers changed pages and the pages a changed layout or shared component affects, else a fallback set (#7055). A capture counts only for the files it shows, so the fallback never passes a changed page whose route is unknown (#7064): see `pages.capture_routes` in [CONFIG.md](../CONFIG.md). `forgedock capture-pages` is a ready-made `pages.capture` command for remote lanes: see `pages.capture` in [CONFIG.md](../CONFIG.md).

## Findings

| Kind | Meaning |
| --- | --- |
| `design_spec_missing` | a page entry with no approved design spec |
| `visual_screenshots_missing` | no screenshot at one of the `viewports` |
| `visual_critique_missing` | no render-critique verdict for the route |
| `visual_critique_failed` | a verdict other than `PASS`, or the deterministic source critique found an empty or label-only box, placeholder copy or a null sample, or a text-only page (an `h1` with no component, media or background) |

With `design.gate: blocking` every finding is a BLOCKER (`Visual: <route> <kind>`) and the review posts `FORGE:GATE_FAILURE`. With `advisory` the same findings are reported and the gate never fails.

## Modified pages (#5648)

The spec requirement follows what the diff does to a page, not its path (`pageChange` in `bin/lean/pagegate.mjs`):

- **new** (added, or no added list or diff to judge by: fails closed) and **rewrite** (any markup, `className`/`style` or import/export line changed, or churn at or over `pages.rewrite_threshold`, default `0.6`, of the file) need an approved FORGE:DESIGN_SPEC.
- **copy** (only text or data lines changed in an existing page) takes the visual-check path: no spec, no new-page SEO/GEO briefs, still the 390px and 1440px screenshots.
- **generated** pages (a `generated/` or `__generated__/` path, a `pages.generated` glob, or an `@generated` header in the first lines) are exempt.

At contract time a page deliverable already on the base is not asked for `page_gate`; the lane precheck judges it from the diff.

## Regression fixture

`bin/lean/design-gate.test.mjs` and `bin/lean/visual-gate.test.mjs` hold the fixture from the 2026-11-09 Hands pages: a plain-text hero (`h1` and prose), empty Needs/Evidence/Action boxes and a bare "Get access" link. A bundle adding it fails the gate; a page with a component hero, filled cards and a real button passes.

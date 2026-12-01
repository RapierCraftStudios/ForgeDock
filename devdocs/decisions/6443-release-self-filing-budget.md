# 6443: release self-filing budget and m halt

**Context.** The release (staging→main) review panel filed every blocking finding plus up to `review.max_filed_findings` (2) non-blocking findings per review pass. Because that cap is per pass, each release minted a fresh budget. In November 2026 the panel filed 96 of this repo's 146 self-filed `review-finding` issues (66%): about 1.85 per release across 53 release merges, about +0.13 of the repo's m of 0.21. NORTHSTAR v2 rule 1 requires every filing path to state its Δm, ship with a cap, and halt self-filing when m's 95% upper bound reaches 1.

**Choice.** `bin/lean/release-subcritical.mjs`, applied in `runReview` (`bin/lean/release-review.mjs`):
- **Blocking findings always file.** They stop the release, so capping them would hide a blocker.
- **Non-blocking findings file up to `release.max_filed_nonblocking` per release** (default 1, 0 valid), in severity order, and a CRITICAL always files whatever its confidence. The overflow is listed as a release-PR note with its reason.
- **The m halt.** Before filing any non-blocking finding, the repo's trailing-28-day m is measured with the `forgedock audit` code (read-only GraphQL). If its 95% upper bound is ≥ 1, none are filed and the notes record the halt and the values.
- **Measurement failure.** It never halts; the budget still bounds the filing.
- **Opt-out.** `release.self_filing_guard: off` skips the measurement.

Expected Δm on this repo: about −0.05 to −0.08.

**Rejected.**
- *Lowering `review.max_filed_findings` globally.* It would also cap lane reviews, and it stays per pass, so releases would still each mint a budget.
- *Capping blocking findings.* That silently ships blockers.
- *Halting on a point estimate of m.* That is too noisy on small windows; the interval upper bound is the NORTHSTAR rule.
- *Dropping overflow findings.* Every finding stays visible as a PR note.

**Review of #6444.** Changes made in response:
- Non-blocking findings take the budget in severity order, and a CRITICAL always files whatever its confidence. Before this, an unconfirmed HIGH could become a note while a MEDIUM filed.
- The budget is one per release, kept in `state.selfFilingUsed`. Every review pass shares it: the default pass, the legacy delta passes and the second round, all of which get `filing`.
- The measurement is bounded: 60 s per `gh` call and a 3-minute deadline. Past either, it is "unmeasured" and never halts.
- The budget is charged per filed issue (`state.selfFilingUsed`, saved at once), so a filing failure or crash mid-pass cannot reset it.

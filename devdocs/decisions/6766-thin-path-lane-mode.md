# Thin-path lane mode: independent probe gate, A/B against the current lane (#6766)

Context: bench E2 (#6743, 2026-12-08) ran 23 merged issues across AlterLab and ForgeDock, graded by a second tester's held-out acceptance probes that neither arm was gated on.
- Thin path (one plain builder session, gated by an independent tester's probes kept only if they fail on base, failures fed back to the same session): **77/83** held-out probes.
- Current lean lane: **58/83**.
- The thin path was never behind on an issue, at 0.79x median cost and 0.17x wall time.
- On every issue where the current lane missed stated behaviour, all its internal gates were green, because it gates on tests it wrote itself.

Decision:
- **Mode.** `lean.lane_mode: current|thin`, default `current`, selectable per issue through the `experiment:` block (`lean.lane_mode` is an `ARM_OVERRIDE_KEYS` entry; stable sha1 arm assignment, logged propensity). Nothing is removed until the experiment says so.
- **Probe fate: artifact, not committed.** Probes are a run artifact, rendered into a `FORGE:THIN_PROBES` issue comment (rebuildable from GitHub, `renderThinArtifact` / `parseManifest`). They are never committed to the target repo: model-written probes are red by construction before the fix and would put never-failing or failing scripts in the product's CI (NORTHSTAR rule 5).
- **Keep filter.** A probe is an oracle only if it fails by assertion (exit 1) on the base tree. Dropped, with a reason: `passes_on_base`, `timeout`, `harness_error` (rc >= 2), `missing`, `tester_reported_error`, `env_unrunnable`. No surviving probe is `THIN_NO_ORACLE`: the lane falls back to today's gates and never merges ungated.
- **Dispute adjudication.** A builder may reply `DISPUTE <id>: <reason>` instead of changing code for a probe. One fresh adjudicator session rules `valid` (back to the builder) or `invalid` (the probe is dropped); no parsable ruling ends the lane `needs-human`.
- **Stop conditions are stuck detectors, not budgets** (#6734, NORTHSTAR rule 2): all probes pass; every failing probe disputed; 3 consecutive rounds with no new best pass count; a builder round with no commit and no dispute. No turn, token or round cap. The only size limit anywhere is the optional `feedbackPrompt` output ceiling, off by default, which logs `THIN_TRUNCATED` when it cuts.
- **Security (#6756).** The tester sees author-trusted issue text and the base tree only (no diff, no context pack, no plan). No probe command comes from an issue body.
- **Experiment end.** `thin-vs-current` declares `until:` and `exit_metric:` (parsed by `parseExperiment`, NORTHSTAR rule 4). Exit metric: `merge_rate` per issue class, with `usd_median`, `wall_p50`, `escape_rate` and `no_oracle_rate` reported beside it (slice 4, #6770). The `until:` date is set in the repo's forge.yaml when the experiment is declared, not here.
- **Slice 1 (#6767)** adds config, the experiment key and the pure `bin/lean/thin.mjs`, the `thin_tester` / `thin_probe` ledger phases, the `thin_probe` trigger and `lane_mode` on `RUN_TERMINAL`. A lane given `thin` emits `THIN_UNWIRED` and runs as `current` until slice 2 (#6768).

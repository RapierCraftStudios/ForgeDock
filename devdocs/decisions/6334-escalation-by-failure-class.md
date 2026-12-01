# 6334: escalation counts failure classes, not signature strings

- `breach` (bin/lean/attempts.mjs) counts a failure by class when `failureClass` names one (`contract.invalid`: zero tests collected, runner CLI usage errors, amendment-validation errors), else by exact signature. Alternating wordings of one defect now reach `max_identical_signature`.
- The ledger keeps an output hash (`out`) per failure; two identical outputs in a row breach at once.
- `UNRUNNABLE_RE` also matches vitest "No test files found" and "0 tests collected".
- `applyAmendments` takes an optional `baseFailing` set: an `unrelated-ci-failure` amendment naming `tests` that pass on base is refused. The engine does not supply `baseFailing` yet, so this is a seam only.
- Old ledgers without `cls`/`out` still load; the class is derived from the stored signature.

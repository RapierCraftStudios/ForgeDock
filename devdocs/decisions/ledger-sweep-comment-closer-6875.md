# Ledger-sweep reason sanitiser strips `--!>` (#6875)

Context: CodeQL js/bad-tag-filter alert 137 flagged the second sanitiser regex in `bin/lean/ledger-sweep.mjs`, which only parsed `-->`.

Decision:
- The `not_planned` reason filter removes `--!?>` and every `<` or `>`, so no HTML comment closer survives in a ledger line.
- The frozen contract suggested dropping the alternative for a bare `[<>]`; that leaves a stray `--` and breaks the existing SEC-2 expectation (preserve P1), so the closer alternative is widened instead.
- Regression test: SEC-3 in `bin/lean/ledger-sweep.test.mjs`.

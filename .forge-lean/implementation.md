forge-stamp: issue=6295 contract=3d366a7aa14a
### Approach
Spec-only fix in commands/analytics.md with a grep regression test; prior commit kept, this one adds UNAVAILABLE to source tables and trims to the spec-size budget.
### Changes
- commands/analytics.md: Source availability rule, Clarity REST fallback (max 3 calls), UNAVAILABLE (reason) in Sources line, Tracking Integrity and Data completeness; condensed Clarity query lists.
- scripts/analytics-spec-fallback.test.sh: asserts endpoint, credentials, 3-call cap, UNAVAILABLE text, completeness, no hardcoded token.
### Acceptance Criteria Status
- R1 ✅ commands/analytics.md:166,190
- R2 ✅ :166 (credentials from documented source)
- R3 ✅ Clarity REST section (max 3 calls)
- R4 ✅ Sources line and Data completeness in report template
- R5 ✅ Source availability rule
- R6 ✅ Source availability rule (GSC, Clarity, Stripe; others already REST)
- R7 ✅ Clarity REST fallback
- R8 ✅ Sources/Tracking tables
- R9 ✅ at most 3 Clarity REST calls
### Verification
- bash scripts/analytics-spec-fallback.test.sh: ok; fails without fix (6 FAIL on base).
- bash scripts/check-spec-size.sh origin/staging: PASS (+1.88%).
- forgedock conformance check: PASS.
### Notes
Spec text only; no env vars.
- Wired analytics-spec-fallback.test.sh into .github/workflows/shell-compat.yml (check-test-wiring passes).

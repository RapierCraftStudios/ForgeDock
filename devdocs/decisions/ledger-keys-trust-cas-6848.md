# Ledger key markers, untrusted comment text, append CAS (#6848)

Context: release review of #6842 found that lane-filed ledger rows were invisible to the sweep, that an outsider's comment text was copied into ledger lines, and that the append compare-and-swap could pass on a stale body.

Choice:
- Two writers, two markers: lanes write `<!-- FORGE:KEY: <source>#<req> -->`, `followups fold` writes `<!-- ledger-key: #<source> <req> -->`. The sweep and the fold read BOTH (`LEDGER_KEY_RE` in `bin/lean/ledger-sweep.mjs`).
- The "not planned" reason comes only from an OWNER/MEMBER/COLLABORATOR comment and is stripped of HTML comments, so outsider text cannot spoof a dedupe key.
- `rollup_append` reads `updated_at` and the body in ONE `gh api` response, so the CAS cannot pass on a body older than its timestamp.

Rejected: converging on one marker (existing ledgers already carry both), and reading `t1` before the body (still two calls, still racy).

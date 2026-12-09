# One living ledger per follow-up category (#6801)

Context: per-batch `host: tasks of batch <id>` and `external: prerequisites of batch <id>` issues sprawled (#6689).

Decision:
- `scripts/file-deferred-followups.sh` finds host, owner and post-deploy aggregates by label `ledger:host|owner|post-deploy`, never by batch id.
- `orchestrate.ledgers.{host,owner,post-deploy}` pin an issue number (`FORGE_LEDGER_*`); absence never creates a per-batch issue.
- Several open ledgers: append to the lowest, label the rest `ledger:merge-sweep`. A failed lookup exits 3 and creates nothing.
- Every line carries `<!-- FORGE:KEY: <source issue>#<requirement id> -->`; append edits one `### #<parent>` section and compares `updated_at` before writing.

## Follow-up (#6848, release review of #6842)

- Two writers, two markers: lanes write `<!-- FORGE:KEY: <source>#<req> -->`, `followups fold` writes `<!-- ledger-key: #<source> <req> -->`. The sweep and the fold read BOTH (`LEDGER_KEY_RE` in `bin/lean/ledger-sweep.mjs`), so lane-filed rows are ticked/struck when the source closes.
- The "not planned" reason is taken only from an OWNER/MEMBER/COLLABORATOR comment and stripped of HTML comments, so an outsider's text cannot spoof a key.
- `rollup_append` reads `updated_at` and the body in ONE `gh api` response, so the compare-and-swap cannot pass on a body older than its timestamp.


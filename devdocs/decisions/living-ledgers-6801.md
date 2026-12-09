# One living ledger per follow-up category (#6801)

Context: per-batch `host: tasks of batch <id>` and `external: prerequisites of batch <id>` issues sprawled (#6689).

Decision:
- `scripts/file-deferred-followups.sh` finds host, owner and post-deploy aggregates by label `ledger:host|owner|post-deploy`, never by batch id.
- `orchestrate.ledgers.{host,owner,post-deploy}` pin an issue number (`FORGE_LEDGER_*`); absence never creates a per-batch issue.
- Several open ledgers: append to the lowest, label the rest `ledger:merge-sweep`. A failed lookup exits 3 and creates nothing.
- Every line carries `<!-- FORGE:KEY: <source issue>#<requirement id> -->`; append edits one `### #<parent>` section and compares `updated_at` before writing.

# One job holds a release (#6860)

Context: `release fix` took no lease, so a local `--resume` job running at the same time could race it on `<id>/state.json` and the release branch.

Choice:
- `runRelease` takes an exclusive `<id>/job.lock` (`wx` create, `{pid}`) via `acquireJobLock` in `bin/lean/release.mjs`; a second job is refused (`status: refused`, `step: lock`) and state.json is left alone.
- `release fix` calls `jobHolder` and refuses (exit 1) while a live pid holds the lock.
- A lock whose pid is dead is stale: it is removed and taken over. The lock is removed when the job ends.

Rejected: a ledger-side lease (managed releases already keep state in the ledger and `fix` refuses there), and advisory pid checks without an exclusive create (two resumes could both pass).

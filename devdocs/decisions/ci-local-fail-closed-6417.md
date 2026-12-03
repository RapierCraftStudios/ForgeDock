# ci-local test cache and context evaluation fail closed; ci audit pages runs (#6417)

Decision: the per-test result cache (`scripts/ci-local/testcache.mjs`, #6374) gives no key (the test always runs) when its
inputs cannot be bounded: the dependency closure still names unseen files after `MAX_DEPTH` (4) scans, or a file loads a
computed path (`require(x)`, `import(expr)`, `import_module(name)`, `__import__(m)`; plain string literals are fine).
Keys are captured before the run: `test-cache filter --json` prints `{cached, run, keys}` and `test-cache record --keys JSON`
stores passes under those pre-run keys, so a file edited mid-run is never stored as a pass. Without `--keys`, record uses the
current key as before.

`github.event.<root>` in workflow expressions reads as null locally only for payload roots that a pull_request event never
carries (`OTHER_EVENT_ROOTS` in `scripts/ci-local/lib.mjs`: merge_group, inputs, issue, comment, push keys, ...; kept for #6366).
Keys a pull_request event does carry (action, number, sender, repository, label, after, ...) are unknown locally, so the job
defers to CI instead of being evaluated against null.

`forgedock ci audit` (`bin/lean/ci-audit.mjs`) pages `actions/runs` (100 per page, at most 10 pages) and reports `truncated`
in JSON and as "first N runs of the last D days, truncated" in text when runs in the window were left unread.

Source: release review of #6412 (INFRA-2, INFRA-3, INFRA-4, SEC-2, CONC-1).

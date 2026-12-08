# Engine caps on what a model sees (#6734)

Principle: limits follow relevance, not token-saving numbers. A cap that stays is a **safety** ceiling (runaway cost or an API hard limit); when it truncates, the engine writes a `*_TRUNCATED` run-log event with byte counts. Tests may assert that a safety cap exists, never a prompt or context size.

| Cap | Where | Value now (was) | Origin | Truncates | Class |
|---|---|---|---|---|---|
| `DEFAULT_CONTEXT_BYTES` | `bin/lean/context.mjs` | 64 KB (6 KB) | #4275, #6736 | history items of the context pack, dropped whole | safety; items are ranked by relation to the issue first; `CONTEXT_PACK_TRUNCATED` |
| `FIX_PROMPT_MAX`, `FIX_CAPS` | `bin/lean/fixround.mjs` | 600k/200k/240k/80k/40k chars (60k/20k/24k/8k/1.5k) | #4363 | fix-session prompt: failure output, diff, contract, summary | safety; `FIX_PROMPT_TRUNCATED` |
| `NARROW_PROMPT_MAX`, `NARROW_CAPS` | `bin/lean/fixround.mjs` | 300k chars (12k) | #5348 | narrow fix prompt | safety; narrow by content, not size; `NARROW_BASELINE_TOKENS` removed (arbitrary) |
| `RESTART_DIFF_MAX_BYTES` | `bin/lean/prompts.mjs` | 400 KB (40 KB) | #4390 | diff hunks in a restart prompt (stat always kept) | safety |
| `REVIEW_DIFF_MAX_BYTES` | `bin/lean/prompts.mjs` | 400 KB (100 KB) | #4129, #5821 | reviewer diff; also the API-eligibility bound | safety; whole file diffs kept, contract deliverables first; `REVIEW_DIFF_TRUNCATED` |
| `boundDiff` stat / omitted list | `bin/lean/prompts.mjs` | 64 KB / 2000 files (8 KB / 300) | #4129 | stat text, omitted-file list | safety |
| `LOG_CAP` | `bin/lean/verify.mjs` | 400k chars (12k) | #4240 | failed-job and precheck log tails given to the builder | safety; `CI_LOG_TRUNCATED` |
| `VERIFY_TEXT_CAP` | `bin/lean/verify.mjs` | 60000 | #4270 | check-run text (GitHub limit 65535) | safety, unchanged |
| `EVIDENCE_CAP` | `bin/lean/lane-audit-llm.mjs` | 100k chars (6k) | #6079 | evidence bundle of the audit model | safety |
| issue body in `northstarPrompt` | `bin/lean/northstar.mjs` | 200k chars (8000) | north-star gate | issue text judged by the gate | safety |
| `BIND_MAX` | `bin/lean/design-gate.mjs` | 100k chars (4000) | #6335 | binding decisions and design spec shown to the builder (newest kept) | safety |
| `MAX_CONTRACT_CHARS`, `MAX_COMMENT_CHARS` | `conformance.mjs`, `render.mjs` | unchanged | | validation limit; GitHub comment limit | safety, unchanged |
| context link/ledger counts, `LINE_MAX` | `bin/lean/context.mjs` | unchanged | #4275 | number of ranked items, one-line width | relevance (ranked), covered by the 64 KB ceiling |
| `.slice(0, N)` in `bin/engine`, `bin/stats` | `events.mjs`, `telemetry.mjs`, `render.mjs` | 200 | | telemetry labels and display text, never model input | safety (display), unchanged |

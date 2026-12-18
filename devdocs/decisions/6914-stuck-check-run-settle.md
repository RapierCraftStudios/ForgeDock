# 6914: a stuck in_progress check-run under a completed+success run counts as pass

Release ci-green (`bin/lean/release-cigreen.mjs`) and the review pre-dispatch read (`ciNotGreen` in `bin/review-staging.mjs`) treated any non-completed check-run as pending, so a GitHub glitch that left one `in_progress` after its workflow run finished blocked the release forever.

`settleStuckChecks` resolves the run from the check's Actions link and counts the row as pass only when the run is `completed` and the matching job concluded success/neutral/skipped. An unreadable run or job lookup leaves the row pending (fail closed).

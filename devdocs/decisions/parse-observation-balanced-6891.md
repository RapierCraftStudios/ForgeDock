# parseObservation scans balanced JSON objects (#6891)

Context: `parseObservation` sliced from the first `{` to the last `}` of the tester reply, so braces in surrounding prose made `JSON.parse` fail and a valid observation was dropped.

Decision:
- `parseObservation` (bin/lean/verify-runner.mjs) runs a string-aware balanced-brace scan from each `{`, parses each candidate, and returns the first object with a boolean `matches`. The fenced block is still preferred; the return shape is unchanged.
- The same pattern in `lane-audit-llm.mjs` and `refactor.mjs` is left for separate work.

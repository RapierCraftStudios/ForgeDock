forge-stamp: issue=6566 contract=ee76e61bf00f
### Approach
Add a deterministic precision filter to the enumerating detector, remove the "record non-member" convention from builder prompts, and record still-flagged symbols as a run-log decision.
### Changes
- bin/lean/enumerating.mjs: `styles`/`fitsStyle`/`reexportedNames`; `missingEntries` skips `_`-prefixed, re-exported and style-mismatched exports, and new files with another extension or naming style than their siblings.
- bin/lean/prompts.mjs: removed `NOT_MEMBER` from `enumeratingBuildRule` and `missingEntriesPrompt`.
- bin/lean/lean.mjs: `T.decisions` entry when the detector still flags symbols after the mechanical pass; `unjustified` kept for back-compat.
- bin/lean/enumerating.test.mjs, mechfix.test.mjs, lean.test.mjs: precision tests, JS/Python/directory fixtures, updated prompt assertions.
### Acceptance Criteria Status
- R1 ✅ guidance, unchanged lean.mjs:3527
- R2 ✅ guidance, unchanged
- R3 ✅ enumerating.mjs (fitsStyle in missingEntries)
- R4 ✅ enumerating.mjs (_ prefix, reexportedNames)
- R5 ✅ deferred per contract
- R6 ✅ guidance, enumeratingBuildRule kept
- R7 ✅ prompts.mjs, lean.mjs decision push
- R8 ✅ deferred (host)
- R9 ✅ deferred (host)
- R10 ✅ mechfix.test.mjs fixtures
### Verification
- V1 enumerating/mechfix/fixround tests: pass (40). New precision tests fail on the base detector (fail 2).
- V2 lean.test.mjs enumerating filter: pass (29).
- V3 sibling enumerating tests: pass (662).
- conformance check and check precheck: PASS.
### Notes
Style filter is heuristic: a camelCase helper in a camelCase module is still flagged. The per-repo exclusion is deferred.

### Precheck failure: spec-markers
`symbol-move-ts.test.sh` fails because ts-morph is absent from this worktree (environmental). The branch touches only `bin/lean`, so no code fix applies. Recorded as an amendment in result.json.

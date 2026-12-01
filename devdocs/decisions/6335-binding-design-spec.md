# 6335: a later FORGE:DESIGN_SPEC / FORGE:DECISION binds the lane

- `bin/lean/design-gate.mjs` `bindingNote` collects the newest approved FORGE:DESIGN_SPEC and the FORGE:DECISION comments; a fresh plan takes all, a resume only those after the last FORGE:CONTRACT (`decisionNote` delegates to it).
- `lean.mjs` appends the note to the plan, contract-step and implement prompts on fresh runs; `reviewerPrompt` now also carries the approved spec.
- `specRouteRows` (design routes only) fails the precheck with `design_route_contradicts_spec` when a newly added page route is deferred by, or missing from, the spec's route list. The route list is read heuristically: a line with defer/reject/do not marks its `/paths` as deferred, other lines as chosen.

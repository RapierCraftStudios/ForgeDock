# 6596: a decomposed child inherits its parent's design approval

- `fileSplit` (`bin/lean/lean.mjs`) copies `design.spec_label` to each filed child whose declared files fall under `design.routes` (a child with no file list is labelled too) and comments a pointer to the parent's spec. Only when design is configured and the parent is approved (label or approved FORGE:DESIGN_SPEC).
- `parentRefOf` / `inheritedApproval` (`bin/lean/design-gate.mjs`) find the parent through `**Parent**: #N`, `Part of #N` or a FORGE:DECOMPOSED link and return only its approved spec comments and spec label; unreadable or unapproved parents add nothing.
- The early gate, the post-freeze gate, the precheck design rows and `designAdmission` (`bin/lean/prefilter.mjs`) merge that inherited approval into the child's own comments and labels. An unapproved parent keeps the gate.

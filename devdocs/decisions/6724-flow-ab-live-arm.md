# 6724: flow-ab live arm and per-type kill switch

- Live types are epic-tracker and measurement (spike Q3, `devdocs/evidence/2026-12-08-flow-spike.md`), not docs-config (0.4% of issues).
- The arm is `assignArm` over `flow-ab:<issue>` (1:4), so a resume keeps its arm; the propensity is logged as a `flow_workflow` DECISION_LOG row (`flowAbRecord`).
- No offline replay gate (#6723 closed, #6901): the live 20% arm plus the kill switch is the gate. A type reverts to fixed once its flow arm has 30 finished lanes and is worse than fixed on merge rate or escape rate; no fixed baseline means no revert.
- `flow.mode` stays off by default; `ab` is promoted by the owner after the agreement gate of #6722.

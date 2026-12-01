# 5821: lean API route is opt-in per role

Direct Messages API calls for one-shot lean roles are enabled per role through `lean.api_roles` (default empty). With no `ANTHROPIC_API_KEY`, or an ineligible call, the role falls back to the CLI session (`lean.api_fallback: cli`, the default); the default path never requires a key. `bin/lean/api-report.mjs` reports the cost delta per role.

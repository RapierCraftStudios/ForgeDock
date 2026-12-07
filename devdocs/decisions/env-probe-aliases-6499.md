---
status: fresh
anchor: bin/lean/preflight.mjs
created: 2026-12-03
---

# Env probe resolves package aliases (#6499)

Status: accepted.

## Decision
`envProbeCommand` treated every declared `env` token as a binary, so the package name `xvfb` raised `env.tool_missing` while `xvfb-run` was installed. `ENV_ALIASES` in `bin/lean/preflight.mjs` maps known package names to their binaries; a token is present when it or any alias is on PATH. Duplicate env issues per ENVSIG were already closed by #6483 (`filed-issue.mjs`); only a concurrent regression test was added.

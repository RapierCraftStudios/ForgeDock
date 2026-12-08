# 6652: structured flagState and exposure-based dormancy

`dormancyReport` (`bin/lean/activation.mjs`) used to flag only flags whose state string was "off". `flagState` may now return `{mode, percent, since, exposure, lastSeen}`; strings are normalised (`normalizeFlagState`) and anything unrecognised is mode `unknown`, which fails closed and is reported.

A flag is dormant after `dormant_days` when off, below its target exposure (`rollouts.targets` per flag, else `rollouts.target_exposure`), starved (`rollouts.starved_days`), or unknown. With no target declared, behaviour is unchanged (only `off` counts).

`rollouts.promote_file` (optional, default absent) lists allow-listed promote commands, read like `.forge/post-deploy-checks.json`. `applyPromotion` runs one only for a recorded owner `promote` decision (never a timeout) and returns an audit record. No lane-phase code is touched.

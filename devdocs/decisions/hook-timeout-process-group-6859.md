# Candidate-deploy hook timeout kills the process group (#6859)

`realSeam.runHook` (bin/lean/release-review.mjs) spawns `sh` detached as its own process group. On timeout it sends SIGKILL to the group (`process.kill(-pid)`), destroys the pipes and resolves with code 124 and the partial output. A grandchild holding stdout open can no longer hang the review. The timeout is `HOOK_STUCK_MS`, overridable in tests via `io.hookMs`.

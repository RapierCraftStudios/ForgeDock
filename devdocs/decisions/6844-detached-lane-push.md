# 6844: a detached-fallback lane pushes HEAD, not the branch name

When `git worktree add` fails because the lane branch is checked out in another worktree (#6765), the lane adds the worktree `--detach`. The local `refs/heads/<branch>` is then the OLD worktree's ref, not the lane's HEAD, so `git push origin <branch>` pushed a stale tip (or nothing) and the lane's commits were left out.

Decision: `gitPush` in `bin/lean/lean.mjs` rewrites the bare branch argument to `HEAD:refs/heads/<branch>` once the lane is detached (`detachedLane`). Normal lanes and `--delete` pushes are unchanged. Regression test: `#6844` in `bin/lean/lean.test.mjs`.

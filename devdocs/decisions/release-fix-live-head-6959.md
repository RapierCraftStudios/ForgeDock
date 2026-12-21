# `release fix` picks onto the live release branch head (#6959)

Context: `pickFixes` took its base from the recorded snapshot or last pick, so a release branch that moved outside the tool (a hand main-sync merge) made it report "already on branch" for a commit the branch lacked, and a refused push printed nothing.

Decision:
- `pickFixes` (`bin/lean/release-snapshot.mjs`) fetches `origin/<release branch>` and picks onto that live head.
- If the recorded head is not an ancestor of the live head, the branch was rewritten: it returns `{err}` and picks nothing.
- A refused push returns `{err}` instead of being swallowed; `bin/lean/release-review.mjs` already blocks on `moved.err`.

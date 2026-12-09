# 6798: claimed.open_pr counts only closing references

`bin/lean/claimed.mjs` `linksIssue` treats an open foreign PR as claiming an issue only through `closingIssuesReferences` or a closing keyword (`fixes|closes|resolves #N`). A bare `#N` mention (for example a follow-up list) is not a claim; before, it blocked admission for as long as the PR stayed open.

The `--status` "CLAIMED by PR" display is #6799 and stall-recovery handling is #6800.

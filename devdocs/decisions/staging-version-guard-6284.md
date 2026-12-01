---
status: fresh
anchor: bin/lean/release-preflight.mjs
created: 2026-12-01
---

# Staging version guard and visible back-sync failure (#6284)

Status: accepted.

## Decision
`publish.yml` cannot always open the staging back-sync PR (the repo setting "Allow GitHub Actions to create and approve pull requests" is off), and `continue-on-error` hid that. A step after "Create GitHub Release" now writes the run summary and fails the run when the sync failed. `stagingHealthStep` refuses to cut a release while staging's `package.json` version is below the default branch's, naming the `chore/sync-version-X.Y.Z` PR to merge. Unreadable versions never refuse. The repo setting itself stays an owner action.

# Seal the whole thin probe directory, not only the manifest scripts (#6796)

Context: #6790 held each manifest-listed probe script in memory and restored it before every run. A remote lane keeps the probe directory inside the builder's worktree, and a probe runs `bash <probeDir>/<file>`, so a helper it sources was still builder-writable.

Decision:
- After the tester runs, every other regular file in the probe directory is held in memory (`snapshotProbeDir`, `bin/lean/thin.mjs`).
- Before each probe run, `sealProbeDir` rewrites a held file that changed, restores a deleted one and removes any entry that is neither held nor a manifest script or `manifest.json`. Each repair emits `THIN_PROBE_TAMPERED` (`probe` is the file name; `extra: true` marks a removed stray entry).
- Helpers must be flat files: a tester-made subdirectory is not held and is removed.
- A relaunched lane restores scripts from `FORGE:THIN_PROBES` only, so it holds no helpers; strays are still removed.

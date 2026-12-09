# Close per-batch aggregate trackers once rolled into the owner tracker (#6686)

Context: per-batch `FORGE:EXTERNAL_BATCH` / `FORGE:HOST_BATCH` trackers stayed open (each `needs-human`) after their items were rolled into the consolidated owner tracker.

Decision:
- `scripts/file-deferred-followups.sh` sweeps at every batch end (including when no items are filed) when `FORGE_OWNER_TRACKER` is set and not under `DRY_RUN`.
- A trusted open per-batch tracker whose unticked items are all ticked or already listed in the owner tracker gets a "Rolled into #N" comment and is closed as completed.
- The sweep lives in the shell script, next to the markers, trust filter and `norm()` dedup; it is best effort and never changes stdout or the exit code.

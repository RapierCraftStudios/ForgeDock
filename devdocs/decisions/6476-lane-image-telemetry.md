---
issue: 6476
status: fresh
anchor: bin/pool/lane-image.mjs
created: 2026-12-02
supersedes: D1 (#6036 contract D1-D4)
---

# ADR: lane image telemetry on top of provideLaneImage (spike amendment of epic #6017)

## Context

#6036 planned its own lane image publish and pull: a GHCR push step in `publish.yml`, `lanePublishedRef`, an `ensureLaneImage` pull-then-build in `agent.mjs` and `docker.tag` (contract D1-D4). Staging already ships that path through #6166 (`provideLaneImage`, `publish.yml` + `lane-image.yml`), #6185 (pull by the publisher-recorded digest) and #6187 (lane_tools variants). The #6036 branch conflicts with it, and merging both would push the same `:<version>` tag twice (one push without the recipe build arg or digest record), which breaks #6185 digest pulls. Decision `d6476-1` supersedes D1: drop D1-D4 and replan only R3, "lane telemetry shows the image version".

## Decision

- `provideLaneImage` already returns `present | pulled | built`; the agent now keeps it (`ensureImage`) instead of discarding it.
- `bin/pool/agent.mjs`: `imageInfo` = `{tag, version, source}`. `version` is the running ForgeDock version when the agent serves the default `forgedock-lane:<version>` tag (its `-t`/`-p` variants are built FROM it); a custom `cfg.image` reports its tag only. `capacity()` and the sandbox view (launch answer) carry `image_tag`, `image_version`, `image_source`. The self-update stores its `provideLaneImage` result as `state.json` `image_source` `{version, tag, source}`, so the restarted agent, which finds the image present, still reports `pulled` or `built`.
- The lane env gets `FORGE_IMAGE_TAG` (the base lane tag), `FORGE_IMAGE_VERSION`, `FORGE_IMAGE_SOURCE` (when known and the spec uses the agent's image).
- `bin/pool/router.mjs`: `status()` agents and the launch answer pass `image_version`/`image_source` beside `engine_version`.
- `bin/lean/sandbox-remote.mjs`: the transport remembers the launch answer's image fields per sandbox (like `placedEngine`, #5931); `result()` adds `imageVersion`/`imageSource` (`withImage`), the result's own values win.
- `bin/lean/orchestrate.mjs`: a remote row keeps `imageVersion`/`imageSource` beside `engineVersion`.
- `bin/lean/lane-audit.mjs`: the `FORGE:LANE_AUDIT` stamp gains `image_version`/`image_source` (argument, else `FORGE_IMAGE_VERSION`/`FORGE_IMAGE_SOURCE`); a remote lane's stamp reads the env the agent set, so `lean.mjs` is unchanged.

## Consequences

- Held child #6036 is dropped (superseded): its publish/pull shipped via #6166/#6185/#6187, its R3 ships here. Epic #6017's design holds: one published, versioned lane image, pulled by digest, with the version visible in lane telemetry.
- `agent_version` in the stamp is still null in pool lanes (`FORGE_AGENT_VERSION` is not set); out of scope here.

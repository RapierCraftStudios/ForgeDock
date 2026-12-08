// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6166: a pool host gets the lane image by PULLING the one publish.yml built (ghcr.io), and builds locally only when the pull fails.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve4 } from "node:dns/promises";
import { DNS_FAIL_RE } from "./docker-dns.mjs";

export const LANE_REGISTRY_IMAGE = "ghcr.io/rapiercraftstudios/forgedock-lane";
/** Label the Dockerfile stamps with the recipe hash (versionOf().image); checked after a pull. */
export const RECIPE_LABEL = "forgedock.recipe";
/** Hosts dockerd contacts for a pull from ghcr.io and for a build FROM docker.io (the IPv4 pins cover exactly these). */
export const REGISTRY_HOSTS = ["ghcr.io", "pkg-containers.githubusercontent.com", "registry-1.docker.io", "auth.docker.io", "production.cloudflare.docker.com"];
/** dockerd/BuildKit dial the AAAA record and do not fall back to A (WSL mirrored networking has no IPv6 route). */
export const IPV6_DIAL_RE = /cannot assign requested address|network is unreachable|dial tcp \[[0-9a-f:]+\]/i;
/** A pull failure worth retrying: DNS, IPv6 dial or connect/timeout errors (not a digest or recipe mismatch). */
const TRANSIENT_PULL_RE = new RegExp(`${DNS_FAIL_RE.source}|${IPV6_DIAL_RE.source}|i/o timeout|connection (?:reset|refused)|TLS handshake|unexpected EOF|EAI_AGAIN|temporary failure in name resolution`, "i");
const PIN_MARK = "# forgedock-ipv4-pin";

const errText = (e) => String(e?.stderr || e?.stdout || e?.message || e || "");

/** Remote ref of the lane image for a ForgeDock version. */
export const remoteLaneImage = (version) => `${LANE_REGISTRY_IMAGE}:${version}`;
/** Tag carrying the image recipe hash, pushed beside the version tag (identifies the recipe independent of a version bump). */
export const remoteRecipeImage = (recipe) => `${LANE_REGISTRY_IMAGE}:r-${recipe}`;

/** Remote ref of a lane_tools variant: the local tag `<base>-t<12 hex>` published as `forgedock-lane:<version>-t<12 hex>` (#6187). */
export const remoteVariantImage = (version, tag) => `${LANE_REGISTRY_IMAGE}:${version}${String(tag).slice(String(tag).lastIndexOf("-t"))}`;

let pinDepth = 0; // concurrent pins share one /etc/hosts edit; the last one out removes it
/**
 * Run `fn` with temporary /etc/hosts IPv4 pins for the registry hosts (lines tagged `# forgedock-ipv4-pin`), removed afterwards,
 * also stale ones left by a crashed agent. Needs write access to the hosts file (the agent runs as root); throws when it has none.
 */
export async function withIpv4Pins(fn, { hosts = REGISTRY_HOSTS, file = "/etc/hosts", resolve = resolve4, log = null } = {}) {
  const strip = (t) => t.split("\n").filter((l) => !l.includes(PIN_MARK)).join("\n");
  if (pinDepth === 0) {
    const lines = [];
    for (const h of hosts) { try { const [ip] = await resolve(h); if (ip) lines.push(`${ip} ${h} ${PIN_MARK}`); } catch { /* no A record: leave that host alone */ } }
    if (!lines.length) throw new Error("ipv4 pins: no A records resolved");
    const cur = readFileSync(file, "utf8");
    writeFileSync(file, `${strip(cur).replace(/\n*$/, "\n")}${lines.join("\n")}\n`);
    log?.info?.(`pinned IPv4 for ${lines.length} registry hosts in ${file}`);
  }
  pinDepth++;
  try { return await fn(); } finally {
    if (--pinDepth === 0) { try { writeFileSync(file, strip(readFileSync(file, "utf8")).replace(/\n*$/, "\n")); } catch (e) { log?.warn?.(`could not remove IPv4 pins from ${file}: ${errText(e)}`); } }
  }
}

/** Startup sweep: drop pins a crashed or killed agent left in `file` (the `finally` above never ran). Never throws; no-op while a pin is live. */
export function sweepIpv4Pins({ file = "/etc/hosts", log = null } = {}) {
  if (pinDepth > 0) return;
  try {
    const cur = readFileSync(file, "utf8");
    if (!cur.includes(PIN_MARK)) return;
    writeFileSync(file, cur.split("\n").filter((l) => !l.includes(PIN_MARK)).join("\n").replace(/\n*$/, "\n"));
    log?.info?.(`removed stale IPv4 pins from ${file}`);
  } catch (e) { log?.warn?.(`could not sweep IPv4 pins from ${file}: ${errText(e)}`); }
}

/** Run `op`; on a docker DNS failure repair the daemon DNS and retry once (#6195); on an IPv6 dial error retry it once under temporary IPv4 pins. A host that cannot pin reports the original error. */
export async function withIpv4Fallback(op, pinOpts = {}) {
  try { return await op(); } catch (e) {
    if (DNS_FAIL_RE.test(errText(e)) && pinOpts.ensureDns) {
      // #6195: dockerd's resolver is broken; set daemon DNS and retry once when docker was restarted.
      pinOpts.log?.warn?.(`docker DNS error; repairing daemon DNS: ${errText(e).slice(-300)}`);
      let fixed = null;
      try { fixed = await pinOpts.ensureDns(); } catch { /* report the original error */ }
      if (!fixed?.restarted) throw e;
      return withIpv4Fallback(op, { ...pinOpts, ensureDns: null });
    }
    if (!IPV6_DIAL_RE.test(errText(e))) throw e;
    pinOpts.log?.warn?.(`IPv6 dial error; retrying with IPv4 pins: ${errText(e).slice(-300)}`);
    try { return await withIpv4Pins(op, pinOpts); } catch (e2) { if (e2 === e || IPV6_DIAL_RE.test(errText(e2))) throw e2; throw e; }
  }
}

/** Release holding the lane-image.json asset ({version, recipe, digest}) that publish.yml/lane-image.yml write after the push (#6185). */
export const laneDigestUrl = (version) => `https://github.com/rapiercraftstudios/forgedock/releases/download/lane-image-v${version}/lane-image.json`;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** Read the publisher-recorded digest of the lane image for `version`: {digest, recipe} or null on any failure (no asset, network, bad JSON). */
export async function fetchLaneDigest(version, { fetch: doFetch = globalThis.fetch, timeoutMs = 15000 } = {}) {
  try {
    const res = await doFetch(laneDigestUrl(version), { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const j = await res.json();
    if (!DIGEST_RE.test(j?.digest ?? "") || (j.version != null && j.version !== version)) return null;
    return { digest: j.digest, recipe: typeof j.recipe === "string" ? j.recipe : "" };
  } catch { return null; }
}

/**
 * Pull the published lane image BY DIGEST (the one publish recorded), confirm the pulled image's RepoDigests contain it, retag it as
 * `image`, and check its recipe label equals `recipe` as a secondary consistency check. A mismatching image is removed again (it must
 * never serve lanes) and rejects. Resolves true on success.
 */
export async function pullLaneImage({ docker, image, version, recipe, digest, log = null, pinOpts = {} }) {
  if (!DIGEST_RE.test(digest ?? "")) throw new Error(`no trusted digest for ${remoteLaneImage(version)}`);
  const remote = `${LANE_REGISTRY_IMAGE}@${digest}`;
  const drop = async () => { try { await docker.removeImage?.(remote); } catch { /* best effort */ } };
  await withIpv4Fallback(() => docker.pull(remote), { ...pinOpts, log });
  const digests = (await docker.imageRepoDigests?.(remote)) ?? [];
  if (!digests.some((d) => d === remote || d.endsWith(`@${digest}`))) { await drop(); throw new Error(`pulled ${remote} reports digests [${digests.join(", ")}], want ${digest}`); }
  const got = await docker.imageLabel(remote, RECIPE_LABEL);
  if (got !== recipe) { await drop(); throw new Error(`pulled ${remote} has recipe ${got || "(none)"}, want ${recipe}`); }
  await docker.tag(remote, image);
  // #6184: the ghcr tag is invisible to pruneLaneImages and would pin the image's layers forever; untagging it frees nothing yet keeps `image`.
  try { await docker.removeImage?.(remote); } catch (e) { log?.warn?.(`could not drop ${remote} tag: ${errText(e).slice(-200)}`); }
  return true;
}

/**
 * Make `image` exist locally: already present, else pulled by recorded digest (only the default `forgedock-lane:<version>` tag has a published
 * counterpart), else built by `build()`. Resolves "present" | "pulled" | "built". `build` is wrapped in the IPv4 fallback too.
 */
export async function provideLaneImage({ docker, image, version, recipe, digest = null, publishable = true, build, log = null, pinOpts = {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pullBackoffMs = [5000, 20000] }) {
  if (await docker.hasImage?.(image)) return "present";
  // #6185: no known digest -> no pull (the recipe label is self-declared by the image); build locally.
  let pullErr = null;
  if (publishable && recipe && digest && docker.pull && docker.tag && docker.imageLabel) {
    // #6623: WSL's DNS tunnel fails intermittently; a published digest is retried with backoff on a transient error before a from-scratch build.
    for (let i = 0; ; i++) {
      try {
        await pullLaneImage({ docker, image, version, recipe, digest, log, pinOpts });
        log?.info?.(`${image} pulled from ${LANE_REGISTRY_IMAGE}@${digest}; no build`);
        return "pulled";
      } catch (e) {
        if (i < pullBackoffMs.length && TRANSIENT_PULL_RE.test(errText(e))) { log?.warn?.(`pull of ${LANE_REGISTRY_IMAGE}@${digest} failed (${errText(e).slice(-200)}); retrying in ${pullBackoffMs[i]}ms`); await sleep(pullBackoffMs[i]); continue; }
        pullErr = e;
        log?.warn?.(`pull of ${LANE_REGISTRY_IMAGE}@${digest} failed, building locally: ${errText(e).slice(-300)}`);
        break;
      }
    }
  }
  try { await withIpv4Fallback(build, { ...pinOpts, log }); } catch (e) {
    if (!pullErr) throw e;
    // bounded (500 + 1200 chars) so the pull text survives upgradeErrorText's 2000-char tail
    throw Object.assign(new Error(`lane image pull failed: ${errText(pullErr).slice(-500)}\nlane image build failed: ${errText(e).slice(-1200)}`), { cause: e });
  }
  return "built";
}

/** Pull the published variant for local `tag` and retag it as `tag` (#6187). Rejects when the registry has none; the caller builds. */
export async function pullVariantImage({ docker, tag, version, log = null, pinOpts = {} }) {
  const remote = remoteVariantImage(version, tag);
  await withIpv4Fallback(() => docker.pull(remote), { ...pinOpts, log });
  await docker.tag(remote, tag);
  log?.info?.(`${tag} pulled from ${remote}; no build`);
  return true;
}

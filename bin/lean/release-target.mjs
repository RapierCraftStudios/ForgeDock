// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What release verification runs against (#6831, epic #6828 slice 3). A release is verified at its own head sha (the checkout of the
 * release branch), never against the moving staging branch or a live staging environment, so a staging merge during the release
 * cannot change the result. A repo whose verification needs a running deployment declares `verify.deploy` in `.forge/release.yaml`
 * (default branch only): a command that receives the release sha as `$1` (and `FORGE_RELEASE_SHA`) and prints the URL of a
 * release-candidate deployment on its last line. The gate then runs against that URL. With no hook, a step that needs a running
 * deployment reports that, it never falls back to the staging environment.
 *
 * Every check the gate runs records `<!-- FORGE:TEST_GATE:TARGET|check=<name>|sha=<sha>|url=<url|-> -->`; `checkTargets` fails the
 * gate when any check ran against another sha or URL, or when a PASS records no target at all. Pure: the hook is run through an
 * injected `run`. The hook command comes from the default-branch policy only, never from an issue or PR body (#6756).
 */

/** A hung hook is a stuck deploy, not a budget: this only bounds a process that never exits. */
export const HOOK_STUCK_MS = 60 * 60_000;
const SHA_RE = /^[0-9a-f]{7,64}$/i;
const URL_RE = /^https?:\/\/[^\s"'<>]+$/i;
const sameSha = (a, b) => SHA_RE.test(String(a)) && SHA_RE.test(String(b)) && (String(a).toLowerCase().startsWith(String(b).toLowerCase()) || String(b).toLowerCase().startsWith(String(a).toLowerCase()));

/** The release-candidate deploy command of a policy (`verify.deploy`) or of the flat config; null when none is declared. */
export const deployHookOf = (config) => {
  const h = config?.verifyDeploy ?? config?.verify?.deploy;
  return typeof h === "string" && h.trim() ? h.trim() : null;
};

/** The URL a hook printed: its last non-empty line, which must be a bare http(s) URL. */
export function parseHookUrl(stdout) {
  const last = String(stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean).pop();
  return last && URL_RE.test(last) ? last : null;
}

/**
 * The verification target of release head `sha`: `{sha, url, source}` with `source` `release-head` (no hook) or `candidate-deploy`.
 * `run(command, {sha, env})` -> `{code, stdout, stderr}`. A failing hook or one that prints no URL is `{error}`: verification never
 * falls back to another environment.
 * @returns {Promise<{sha: string, url: string|null, source: string}|{error: string}>}
 */
export async function resolveTarget({ config, sha, run }) {
  if (!SHA_RE.test(String(sha ?? ""))) return { error: "no release head sha to verify" };
  const hook = deployHookOf(config);
  if (!hook) return { sha, url: null, source: "release-head" };
  let r;
  try { r = await run(hook, { sha, env: { FORGE_RELEASE_SHA: sha } }); } catch (e) { return { error: `verify.deploy hook could not run: ${String(e?.message ?? e).split("\n")[0]}` }; }
  if (r?.code !== 0) return { error: `verify.deploy hook failed for ${sha.slice(0, 8)} (exit ${r?.code}): ${String(r?.stderr ?? r?.stdout ?? "").trim().split("\n").pop()?.slice(0, 200) ?? ""}` };
  const url = parseHookUrl(r.stdout);
  return url ? { sha, url, source: "candidate-deploy" } : { error: `verify.deploy hook for ${sha.slice(0, 8)} printed no URL on its last line` };
}

/** The args the test gate takes for a target: `--head <sha>` always, `--target-url <url>` with a candidate deployment. */
export const targetArgs = (t) => (t?.sha ? ` --head ${t.sha}${t.url ? ` --target-url ${t.url}` : ""}` : "");

export const targetMarker = ({ check, sha, url }) => `<!-- FORGE:TEST_GATE:TARGET|check=${check}|sha=${sha}|url=${url || "-"} -->`;

/** Every TARGET marker of a gate output: `{check, sha, url}` (url null when `-`). */
export function parseTargets(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(/<!--\s*FORGE:TEST_GATE:TARGET\|check=([^|>]*)\|sha=([^|>\s]*)\|url=([^|>\s]*)\s*-->/g)) out.push({ check: m[1], sha: m[2], url: m[3] === "-" ? null : m[3] });
  return out;
}

/**
 * The gate verdict on where its checks ran. Fails when a check ran against another sha than `target.sha`, against a URL other than
 * the candidate deployment (or against any URL when none was declared), or when the gate PASSed with no target recorded.
 * @returns {{ok: boolean, reasons: string[], targets: {check: string, sha: string, url: string|null}[]}}
 */
export function checkTargets({ text, target }) {
  const targets = parseTargets(text), reasons = [];
  if (!target?.sha) return { ok: false, reasons: ["no verification target resolved"], targets };
  for (const t of targets) {
    if (!sameSha(t.sha, target.sha)) reasons.push(`check ${t.check || "?"} ran against ${String(t.sha).slice(0, 8)}, not the release head ${target.sha.slice(0, 8)}`);
    if ((target.url ?? null) !== t.url) reasons.push(`check ${t.check || "?"} ran against ${t.url ?? "no URL"}, not ${target.url ?? "the release head checkout (no candidate deployment declared)"}`);
  }
  const verdict = [...String(text ?? "").matchAll(/FORGE:TEST_GATE:RESULT=(BLOCK|PASS|SKIP)/g)].pop()?.[1];
  if (verdict === "PASS" && !targets.length) reasons.push(`the gate passed without recording the sha it ran against (release head ${target.sha.slice(0, 8)})`);
  return { ok: !reasons.length, reasons, targets };
}

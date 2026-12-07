// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// Staging attribution (#6604): code-scanning alerts present on staging but not on main, each attributed to the PR that introduced it,
// so a finding is filed when its PR merges and not at release-cut time. Pure logic plus a thin gh CLI entry used by
// .github/workflows/staging-main-relative.yml.
import { execFileSync } from "node:child_process";
import { stampBody } from "./lean/origin-stamp.mjs";

/** Identity of an alert across branches: rule + file + start line (instance commit differs per ref). */
export const alertKey = (a) => `${a.rule?.id ?? a.rule ?? ""}|${a.most_recent_instance?.location?.path ?? a.path ?? ""}|${a.most_recent_instance?.location?.start_line ?? a.line ?? ""}`;

/**
 * @param {{stagingAlerts: object[], mainAlerts: object[], prOfCommit: (sha: string) => number|null, filed?: Iterable<string>}} o
 *   filed: alert keys already filed (marker in an existing issue), never re-filed.
 * @returns {{pr: number|null, alerts: object[]}[]} open alerts new relative to main, grouped by introducing PR (null = unattributed, one group).
 */
export function attributeAlerts({ stagingAlerts = [], mainAlerts = [], prOfCommit, filed = [] }) {
  const onMain = new Set(mainAlerts.filter((a) => a.state === "open").map(alertKey));
  const done = new Set(filed);
  const groups = new Map();
  for (const a of stagingAlerts) {
    if (a.state !== "open") continue;
    const k = alertKey(a);
    if (onMain.has(k) || done.has(k)) continue;
    const sha = a.first_commit_sha ?? a.most_recent_instance?.commit_sha;
    let pr = null;
    try { pr = (sha && prOfCommit(sha)) || null; } catch { pr = null; }
    if (!groups.has(pr)) groups.set(pr, []);
    groups.get(pr).push({ ...a, key: k });
  }
  return [...groups].map(([pr, alerts]) => ({ pr, alerts }));
}

/** Issue title/body for one group; the body carries one `FORGE:STAGING_ALERT key=` marker per alert for dedup. */
export function renderIssue({ pr, alerts }) {
  const who = pr ? `PR #${pr}` : "an unattributed staging commit";
  const rows = alerts.map((a) => `- ${a.rule?.id ?? "alert"} at ${a.most_recent_instance?.location?.path ?? "?"}:${a.most_recent_instance?.location?.start_line ?? "?"} (${a.html_url ?? ""})`).join("\n");
  const marks = alerts.map((a) => `<!-- FORGE:STAGING_ALERT key=${a.key} -->`).join("\n");
  return { title: `Code scanning: ${alerts.length} new alert(s) on staging introduced by ${who}`, body: `Alerts present on staging and absent on main, attributed to ${who}:\n\n${rows}\n\n${marks}\n` };
}

export const filedKeys = (bodies) => bodies.flatMap((b) => [...String(b).matchAll(/<!-- FORGE:STAGING_ALERT key=(.+?) -->/g)].map((m) => m[1]));

function gh(args) { return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); }

/** CLI: node bin/staging-attribution.mjs --repo o/r [--staging staging] [--main main] [--dry-run] */
export function main(argv) {
  const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
  const repo = opt("repo"), staging = opt("staging", "staging"), main = opt("main", "main"), dry = argv.includes("--dry-run");
  if (!repo) { console.error("staging-attribution: --repo required"); return 2; }
  const alerts = (ref) => JSON.parse(gh(["api", "--paginate", "--slurp", `repos/${repo}/code-scanning/alerts?state=open&per_page=100&ref=refs/heads/${ref}`])).flat();
  const prOfCommit = (sha) => JSON.parse(gh(["api", `repos/${repo}/commits/${sha}/pulls`]))[0]?.number ?? null;
  const bodies = JSON.parse(gh(["issue", "list", "-R", repo, "--state", "all", "--search", "FORGE:STAGING_ALERT in:body", "--json", "body", "--limit", "200"])).map((i) => i.body);
  const groups = attributeAlerts({ stagingAlerts: alerts(staging), mainAlerts: alerts(main), prOfCommit, filed: filedKeys(bodies) });
  for (const g of groups) {
    const { title, body } = renderIssue(g);
    if (dry) { console.log(title); continue; }
    gh(["issue", "create", "-R", repo, "--title", title, "--body", stampBody(body, "staging-attribution"), "--label", "review-finding"]);
    if (g.pr) gh(["pr", "comment", String(g.pr), "-R", repo, "--body", `Code scanning found ${g.alerts.length} alert(s) on staging introduced by this PR; filed ahead of the release cut.`]);
  }
  console.log(`staging-attribution: ${groups.reduce((n, g) => n + g.alerts.length, 0)} new alert(s) in ${groups.length} group(s)`);
  return 0;
}
if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2)));

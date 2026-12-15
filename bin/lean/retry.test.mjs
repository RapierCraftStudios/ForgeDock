import { test } from "node:test";
import assert from "node:assert/strict";
import { pollUntil, GH_TRANSIENT_RE as NET_RE } from "./retry.mjs";

test("pollUntil returns the first truthy probe value, sleeping between tries", async () => {
  let n = 0, t = 0; const sleeps = [];
  const v = await pollUntil(() => (++n >= 3 ? "ok" : null), { timeoutMs: 100, pollMs: 7, sleep: async (ms) => { sleeps.push(ms); t += ms; }, now: () => t });
  assert.equal(v, "ok"); assert.deepEqual(sleeps, [7, 7]);
});

test("pollUntil returns null once the timeout passes, probing at least once", async () => {
  let t = 0, n = 0;
  const v = await pollUntil(() => { n++; return null; }, { timeoutMs: 20, pollMs: 10, sleep: async (ms) => { t += ms; }, now: () => t });
  assert.equal(v, null); assert.ok(n >= 3);
  assert.equal(await pollUntil(() => null, { timeoutMs: -1, pollMs: 1, sleep: async () => {}, now: () => 0 }), null);
});

test("gh network failures are transient, validation errors are not (2026-11-26: a dropped connection during gh pr merge became an engine-error)", () => {
    for (const t of ["error connecting to api.github.com", "check your internet connection", "dial tcp: lookup api.github.com: no such host", "net/http: TLS handshake timeout", "read tcp: i/o timeout", "connect: connection refused"]) assert.ok(NET_RE.test(t), t);
    for (const t of ["HTTP 422: Validation Failed", "GraphQL: Could not resolve to a PullRequest", "HTTP 404: Not Found"]) assert.ok(!NET_RE.test(t), t);
});

// #6287: a status number is transient only in a transport-shaped phrase, never as an issue number.
test("GH_TRANSIENT_RE ignores bare 50x numbers such as issue #503", () => {
  for (const t of ["dependency #503 could not be read", "issue 502 not found", "Could not resolve to an issue with the number of 504", "see #500"]) assert.equal(NET_RE.test(t), false, t);
  for (const t of ["HTTP 503", "gh: status 502", "status: 504", "502 Bad Gateway", "503 Service Unavailable", "error connecting to api.github.com", "read tcp: i/o timeout", "connection reset by peer"]) assert.equal(NET_RE.test(t), true, t);
});

import { GH001_RE, PUSH_TRANSIENT_RE } from "./retry.mjs";
test("GH001_RE matches GitHub's oversize rejection, not unrelated push errors (#6924)", () => {
  const msg = "remote: error: File web/core.123 is 2204.31 MB; this exceeds GitHub's file size limit of 100.00 MB\nremote: error: GH001: Large files detected.";
  assert.ok(GH001_RE.test(msg));
  assert.ok(!PUSH_TRANSIENT_RE.test(msg));
  for (const m of ["! [rejected] a -> a (non-fast-forward)", "remote: error: GH006: Protected branch update failed", "RPC failed; HTTP 502"]) assert.ok(!GH001_RE.test(m), m);
});

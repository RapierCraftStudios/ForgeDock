// #6529: the blocked-label poll is one GraphQL batch per tick and falls back to the list read when the batch fails.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { makeGhReader } from "./gh-reader.mjs";
import { makeBlockedPoll } from "./poll-batch.mjs";

const fakeGh = ({ blocked = [], down = false } = {}) => {
  const st = { calls: [], down };
  st.gh = async (args) => {
    st.calls.push(args);
    if (st.down) throw new Error("dial tcp: lookup api.github.com: no such host");
    const q = args.find((a) => a.startsWith("query="));
    const repository = {};
    for (const m of q.matchAll(/i(\d+):issue/g)) {
      const n = Number(m[1]);
      repository[`i${n}`] = { number: n, state: n === 3 ? "CLOSED" : "OPEN", stateReason: null, updatedAt: "2026-01-01T00:00:00Z", milestone: null, labels: { nodes: blocked.includes(n) ? [{ name: "blocked" }] : [] }, comments: { totalCount: 0 } };
    }
    return JSON.stringify({ data: { repository } });
  };
  return st;
};

describe("blocked poll batch (#6529)", () => {
  it("60 issues cost one gh spawn and return only the open blocked ones", async () => {
    const f = fakeGh({ blocked: [2, 3, 40] });
    const reader = makeGhReader({ gh: f.gh, repo: "o/r" });
    const poll = makeBlockedPoll({ reader, label: "blocked", issues: () => Array.from({ length: 60 }, (_, i) => i + 1), fallback: async () => { throw new Error("no fallback"); } });
    assert.deepEqual(await poll(), [2, 40]); // #3 is closed
    assert.equal(f.calls.length, 1);
  });
  it("a failed batch falls back to the list read", async () => {
    const f = fakeGh({ down: true });
    const reader = makeGhReader({ gh: f.gh, repo: "o/r" });
    const poll = makeBlockedPoll({ reader, label: "blocked", issues: () => [1, 2], fallback: async () => [7] });
    assert.deepEqual(await poll(), [7]);
  });
  it("no issues is an empty set without a spawn", async () => {
    const f = fakeGh();
    const poll = makeBlockedPoll({ reader: makeGhReader({ gh: f.gh, repo: "o/r" }), label: "blocked", issues: () => [], fallback: async () => [9] });
    assert.deepEqual(await poll(), []);
    assert.equal(f.calls.length, 0);
  });
});

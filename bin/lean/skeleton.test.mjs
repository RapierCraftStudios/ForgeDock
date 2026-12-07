// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { segmentSpans, spanPromptBlock, resolveSpans, fillTestPlanRows, deriveReproCommand } from "./skeleton.mjs";
import { inIssue, validateContract } from "./conformance.mjs";

const PY = `## Bug
The scraper drops the \`Retry-After\` header on **429 responses**. Callers then retry at once.

| rule | root cause |
|---|---|
| \`Rn: quote is not verbatim\` | the planner "tidies" text |

- [ ] fetch() must honour Retry-After before the next attempt
\`\`\`python
def fetch(url): return session.get(url)
\`\`\`
<!-- FORGE:STATE {"hidden": "comment text that must not become a span"} -->
`;
const TS = `1. \`parseConfig\` returns undefined for an empty file.
2. The CLI exits 0 even when the config is invalid, which hides the failure.
`;

describe("skeleton spans", () => {
  it("segments python-style markdown (prose, table cell, list item, code line) into verbatim spans", () => {
    const spans = segmentSpans(PY);
    const texts = spans.map((s) => s.text);
    assert.ok(texts.includes("Callers then retry at once."));
    assert.ok(texts.some((t) => t.includes("quote is not verbatim")));
    assert.ok(texts.includes("fetch() must honour Retry-After before the next attempt"));
    assert.ok(texts.includes("def fetch(url): return session.get(url)"));
    assert.ok(!texts.some((t) => /comment text|FORGE|---/.test(t)));
    assert.deepEqual(spans.map((s) => s.id), spans.map((_, i) => `S${i + 1}`));
    for (const s of spans) assert.ok(inIssue(s.text, PY), s.text);
  });
  it("segments ts-style numbered items and sentences", () => {
    const texts = segmentSpans(TS).map((s) => s.text);
    assert.ok(texts.includes("`parseConfig` returns undefined for an empty file."));
    assert.ok(texts.includes("The CLI exits 0 even when the config is invalid, which hides the failure."));
  });
  it("leaves no <!-- from nested comments in any span", () => {
    const nested = "<!<!-- x -->-- a visible line that is long enough to quote\n<!-- unterminated comment tail that is long enough to quote";
    const texts = segmentSpans(nested).map((s) => s.text);
    assert.ok(!texts.some((t) => t.includes("<!--")), JSON.stringify(texts));
  });
  it("lists spans in the prompt block and is empty without spans", () => {
    assert.equal(spanPromptBlock([]), "");
    assert.match(spanPromptBlock(segmentSpans(TS)), /S1: .*parseConfig/);
  });
  it("resolves span ids to verbatim quotes", () => {
    const spans = segmentSpans(PY), s = spans.find((x) => /honour Retry-After/.test(x.text));
    const c = { requirements: [{ id: "R1", span: s.id.toLowerCase(), disposition: "deliver" }, { id: "R2", span: "S999", quote: "kept as written", disposition: "defer" }] };
    assert.equal(resolveSpans(c, spans), 1);
    assert.equal(c.requirements[0].quote, s.text);
    assert.equal("span" in c.requirements[0], false);
    assert.equal(c.requirements[1].quote, "kept as written");
    assert.ok(inIssue(c.requirements[0].quote, PY));
  });
});

describe("skeleton rows and repro command", () => {
  it("fills a test_plan row per deliver requirement", () => {
    const c = { requirements: [{ id: "R1", disposition: "deliver" }, { id: "R2", disposition: "defer" }, { id: "R3", disposition: "deliver" }], test_plan: [{ requirement: "R1", proof: "p" }] };
    assert.equal(fillTestPlanRows(c), 1);
    assert.deepEqual(c.test_plan.map((t) => t.requirement), ["R1", "R3"]);
    assert.equal(c.test_plan[1].proof, "");
    assert.equal(fillTestPlanRows(c), 0);
  });
  it("derives the repro command", () => {
    assert.equal(deriveReproCommand({ path: "tests/test_scrape.py", id: "test_retry" }), "pytest tests/test_scrape.py::test_retry");
    assert.equal(deriveReproCommand({ path: "bin/lean/x.test.mjs", id: "does a thing" }), "node --test --test-name-pattern='does a thing' bin/lean/x.test.mjs");
    assert.equal(deriveReproCommand({ path: "src/config.test.ts", id: "empty file" }), "npx vitest run src/config.test.ts -t 'empty file'");
    assert.equal(deriveReproCommand({ path: "api/tests/test_a.py", id: "test_a" }, { api: "poetry run pytest" }), "poetry run pytest api/tests/test_a.py::test_a");
    assert.equal(deriveReproCommand({ path: "a.py", id: "t", command: "pytest a.py" }), null);
    assert.equal(deriveReproCommand({ path: "a.rb", id: "t" }), null);
    assert.equal(deriveReproCommand({ path: "a.py", id: "it's" }), null);
  });
  it("a skeleton-built bug contract passes the quote, row and repro-shape rules", () => {
    const issue = "The scraper drops the Retry-After header on 429 responses.\n";
    const spans = segmentSpans(issue);
    const c = { requirements: [{ id: "R1", span: spans[0].id, disposition: "deliver" }], deliverables: [{ id: "D1", path: "src/scrape.py", change: "keep the header", requirements: ["R1"] }], preserve: [], validate: [{ id: "V1", command: "pytest tests/test_scrape.py" }], repro_test: { path: "tests/test_scrape.py", id: "test_retry_after" } };
    c.repro_test.command = deriveReproCommand(c.repro_test);
    resolveSpans(c, spans); fillTestPlanRows(c);
    const bad = validateContract(c, issue, { repro: true, testPlan: true }).problems.filter((p) => /not verbatim|needs a row|repro_test must be/.test(p));
    assert.deepEqual(bad, []);
  });
});

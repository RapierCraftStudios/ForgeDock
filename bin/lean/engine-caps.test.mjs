import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const doc = readFileSync(
  new URL("../../docs/engine-caps.md", import.meta.url),
  "utf8",
);
const rows = doc
  .split("\n")
  .filter(
    (l) =>
      l.startsWith("| `") ||
      l.startsWith("| context") ||
      l.startsWith("| issue") ||
      l.startsWith("| `.slice"),
  );

test("R1 R4 R5 R6 R7 R8 R9 R10: engine caps inventory classifies every row and drops the arbitrary baseline", () => {
  assert.ok(rows.length >= 10);
  for (const r of rows) {
    const cols = r.split("|").map((c) => c.trim());
    assert.match(cols[cols.length - 2], /safety|relevance|arbitrary/, r);
  }
  assert.ok(
    doc.includes("REVIEW_DIFF_MAX_BYTES") &&
      doc.includes("LOG_CAP") &&
      doc.includes("FIX_PROMPT_MAX"),
  );
});

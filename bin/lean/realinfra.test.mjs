// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { addRealInfraRow, realInfraClasses, realInfraAdvisories, runtimeVerb, fakeOnlyRuntimeRows } from "./realinfra.mjs";
import { validateContract, decide } from "./conformance.mjs";

describe("#6494 real-infra classes", () => {
  it("detects migration, model, queue and route deliverables", () => {
    assert.deepEqual(realInfraClasses(["db/migrations/0597_hands.sql", "app/models/hands_task.py", "app/workers/runner.py", "app/routers/hands.py"]), ["migration", "model", "queue", "route"]);
  });
  it("ignores tests, docs and plain modules", () => {
    assert.deepEqual(realInfraClasses(["tests/models/test_task.py", "app/models.test.ts", "docs/guide.md", "src/util.mjs", "src/format.js"]), []);
  });
  it("runtimeVerb matches claims, not code spans", () => {
    assert.ok(runtimeVerb("A delegated run executes on the remote worker"));
    assert.ok(!runtimeVerb("The helper `runs` is renamed"));
    assert.ok(!runtimeVerb("The label is shown in the header"));
  });
});

// AlterLab #39822: migration 0597 CHECK (execution IN ('remote','local')) + fake-only validate
const Q = "A delegated run executes on the chosen worker.";
const contract = (validate) => ({
  requirements: [{ id: "R1", quote: Q, disposition: "deliver" }],
  deliverables: [{ id: "D1", path: "db/migrations/0597_hands.sql" }, { id: "D2", path: "app/hands/runner.py" }],
  preserve: [], validate,
});
describe("#6494 replay of AlterLab #39822", () => {
  const fake = contract([{ id: "V1", command: "pytest tests/test_runs_fake.py" }]);
  const real = contract([{ id: "V1", command: "pytest tests/test_runs_fake.py" }, { id: "V2", command: "pytest tests/test_runs_db.py", env: ["postgres"] }]);
  it("freeze advises a sandbox V-row when none exists", () => {
    assert.equal(realInfraAdvisories(fake).length, 1);
    assert.equal(realInfraAdvisories(real).length, 0);
    assert.equal(validateContract(fake, Q).advisories, undefined); // never part of the freeze verdict
  });
  it("fake-only runtime evidence is unverified, a sandbox run is not", () => {
    const rows = [{ id: "R1", validated_by: "V1" }];
    assert.equal(fakeOnlyRuntimeRows(fake, rows, ["tests/test_runs_fake.py"]).length, 1);
    assert.equal(fakeOnlyRuntimeRows(real, [{ id: "R1", validated_by: "V1, V2" }], ["tests/test_runs_fake.py"], ["postgres"]).length, 0);
    assert.equal(fakeOnlyRuntimeRows(fake, rows, []).length, 0);
  });
  it("decide emits conformance.e2e_unverified runtime_fake_only", () => {
    const review = { verdict: "CONFORMS", requirements: [{ id: "R1", status: "implemented", evidence: "app/hands/runner.py:1", validated_by: "V1" }], issue_coverage: [{ quote: Q, status: "covered", contract_ids: ["R1"] }], scope: [], preserve: [], regressions: [] };
    const ctx = { contract: fake, changedFiles: ["db/migrations/0597_hands.sql", "app/hands/runner.py"], issueText: Q, pathExists: () => true, e2e: { faked: ["tests/test_runs_fake.py"], sandboxes: ["postgres"] } };
    const d = decide(review, ctx);
    assert.ok((d.failures ?? []).some((f) => f.kind === "runtime_fake_only" && f.code === "conformance.e2e_unverified"), JSON.stringify(d.failures));
  });
  it("freeze adds a sandbox V-row when a sandbox is configured, and only then", () => {
    const out = addRealInfraRow(fake, ["postgres"]);
    const row = out.validate.find((v) => v.real_infra);
    assert.deepEqual([row.id, row.env, row.command], ["VRI", ["postgres"], "pytest tests/test_runs_fake.py"]);
    assert.equal(realInfraAdvisories(out).length, 0);
    assert.equal(addRealInfraRow(fake, []), fake);
    assert.equal(addRealInfraRow(real, ["postgres"]), real);
    const plain = { ...fake, deliverables: [{ id: "D1", path: "src/util.mjs" }] };
    assert.equal(addRealInfraRow(plain, ["postgres"]), plain);
  });
});

// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { extractConstraints, findLiteralViolations, tablesWritten, repoConstraints, enumLiteralFindings, describeViolation } from "./enumconstraints.mjs";

const FX = new URL("./fixtures/enum-literals/", import.meta.url).pathname;
const fx = () => readdirSync(FX).map((n) => ({ path: `app/${n}`, text: readFileSync(join(FX, n), "utf8") }));
const code = (text) => [{ path: "app/x.py", text }];
const sh = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

describe("enumconstraints (#6496)", () => {
  const c = extractConstraints(fx());
  it("extracts the CHECK set and the protocol constants of the written table", () => {
    assert.deepEqual(c.tables.map((t) => [t.table, t.column, t.allowed]), [["hands_tasks", "execution", ["remote", "local"]]]);
    assert.deepEqual(c.constants.map((k) => k.name).sort(), ["EXECUTION_LOCAL", "EXECUTION_REMOTE"]);
  });
  it("flags HandsTask(execution=\"cloud\") on the AlterLab fixture and names the constants", () => {
    const v = findLiteralViolations(fx().filter((f) => f.path.endsWith("triggers.py")), c);
    assert.equal(v.length, 1);
    assert.equal(v[0].literal, "cloud");
    assert.equal(v[0].line, 5);
    assert.deepEqual(v[0].suggest.sort(), ["EXECUTION_LOCAL", "EXECUTION_REMOTE"]);
    assert.match(describeViolation(v[0]), /outside CHECK \(remote, local\)/);
  });
  it("accepts constants and in-set literals; ignores unconstrained columns, other models and nested calls", () => {
    for (const src of ['HandsTask(execution=proto.EXECUTION_REMOTE)', 'HandsTask(execution="local")', 'HandsTask(mode="cloud")',
      'Other(execution="cloud")', 'HandsTask(mode=f(execution="cloud"))', 'HandsTask(execution == "cloud")', 'x = {"execution": "cloud"}'])
      assert.deepEqual(findLiteralViolations(code(src), c), [], src);
  });
  it("flags update calls and TS object syntax; tablesWritten lists constructed models", () => {
    assert.equal(findLiteralViolations(code('session.query(T).update(execution="cloud")'), c).length, 1);
    assert.equal(findLiteralViolations([{ path: "a.ts", text: 'HandsTask({ execution: "cloud" })' }], c).length, 1);
    assert.deepEqual(tablesWritten(code('HandsTask(mode="w")'), c), ["hands_tasks"]);
    assert.deepEqual(tablesWritten(code('Other()'), c), []);
  });
  it("reads an alembic CheckConstraint and skips fixture paths", () => {
    const a = extractConstraints([{ path: "m/versions/1.py", text: 'op.create_table("jobs", sa.Column("kind", sa.Text), sa.CheckConstraint("kind IN (\'a\',\'b\')"))' }]);
    assert.deepEqual(a.tables.map((t) => [t.table, t.column]), [["jobs", "kind"]]);
    assert.deepEqual(findLiteralViolations([{ path: "tests/fixtures/x.py", text: 'Job(kind="z")' }], a), []);
  });
  it("git: reports only literals in files changed base...HEAD", () => {
    const d = tmpDir("enumlit-");
    sh(d, "init", "-q", "-b", "main");
    cpSync(FX, join(d, "db"), { recursive: true });
    writeFileSync(join(d, "db", "old_bad.py"), 'HandsTask(execution="old")\n');
    sh(d, "add", "-A"); sh(d, "commit", "-qm", "base");
    sh(d, "checkout", "-q", "-b", "lane");
    writeFileSync(join(d, "db", "new_bad.py"), 'HandsTask(execution="cloud")\n');
    sh(d, "add", "-A"); sh(d, "commit", "-qm", "lane");
    const got = enumLiteralFindings({ cwd: d, base: "main" });
    assert.deepEqual(got.map((v) => [v.path, v.literal]), [["db/new_bad.py", "cloud"]]);
    assert.equal(repoConstraints({ cwd: d }).constants.length, 2);
  });
});

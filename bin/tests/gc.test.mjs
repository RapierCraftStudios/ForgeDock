// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// forgedock gc reaper (#4180): injected docker/git/gh/ps/fs probes; real temp dirs, never real docker/git/gh/kill.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync, readFileSync, utimesSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpDir } from "./_tmp.mjs";
import { parseGcArgs, parseDuration, planGc, applyGc, runGc, parseDockerTime, GC_SCOPES } from "../gc.mjs";

const H = 3600e3, NOW = Date.parse("2026-10-20T12:00:00Z"), HOST = "testhost";
const DESTRUCTIVE = /^(rm|volume rm|worktree remove|branch -D|push origin --delete)/;

/**
 * World: temp home + repo dir, and fake probes. `git.toplevel[dir]`, `git.dirty[dir]`, `git.unpushed[dir]` drive work
 * checks; `branches.local/remote` = [[name, unixSeconds]]; `issues[n]` = state or "INVALID"; `openPrs` = head names.
 */
function world(over = {}) {
  const base = tmpDir("gc-test-");
  const home = join(base, "home"), repo = join(base, "repo");
  const wtRoot = join(repo, ".claude", "worktrees");
  mkdirSync(wtRoot, { recursive: true }); mkdirSync(join(home, ".forge", "tmp"), { recursive: true });
  const w = {
    base, home, repo, wtRoot, ledgerRoot: join(home, ".forge", "ledger"), tmpRoot: join(home, ".forge", "tmp"),
    calls: { docker: [], git: [], gh: [], kill: [] },
    containers: [], volumes: [], registered: [], checkedOut: [], toplevel: {}, dirty: {}, unpushed: {}, unpushedBranch: {},
    branches: { local: [], remote: [] }, issues: {}, openPrs: [], alive: new Set(), ppid: {}, procs: {}, dockerDown: false,
    ...over,
  };
  w.probes = {
    cwd: repo, host: HOST, ledgerRoot: w.ledgerRoot, forgeTmpRoot: w.tmpRoot, worktreeRoot: wtRoot,
    protectedBranches: ["main", "master", "staging"],
    alive: (pid) => w.alive.has(Number(pid)),
    ppid: (pid) => w.ppid[pid] ?? 0,
    procsInDir: (d) => w.procs[resolve(d)] ?? [],
    killPid: async (pid, marker) => { w.calls.kill.push([pid, marker]); w.alive.delete(Number(pid)); return true; },
    dirSize: () => 1024,
    async docker(args) {
      w.calls.docker.push(args.join(" "));
      if (w.dockerDown) throw new Error("docker: command not found");
      if (args[0] === "ps") return w.containers.map((c) => JSON.stringify(c)).join("\n");
      if (args[0] === "volume" && args[1] === "ls") return w.volumes.map((v) => JSON.stringify(v)).join("\n");
      if (args[0] === "volume" && args[1] === "inspect") return args.slice(4).map((n) => `${n}\t${w.volumes.find((v) => v.Name === n)?.CreatedAt ?? ""}`).join("\n");
      return "";
    },
    async git(args, { cwd } = {}) {
      w.calls.git.push(`${args.join(" ")} @${cwd}`);
      const a = args.join(" ");
      if (a === "worktree list --porcelain") return [`worktree ${repo}`, ...w.registered.flatMap((d) => [`worktree ${d}`, ...(w.checkedOut[d] ? [`branch refs/heads/${w.checkedOut[d]}`] : [])])].join("\n");
      if (a === "rev-parse --show-toplevel") { if (!w.toplevel[resolve(cwd)]) throw new Error("fatal: not a git repository"); return resolve(cwd) + "\n"; }
      if (a === "status --porcelain") return w.dirty[resolve(cwd)] ? " M file\n" : "";
      if (a === "rev-list HEAD --not --remotes") return w.unpushed[resolve(cwd)] ? "abc123\n" : "";
      if (args[0] === "rev-parse" && args[1] === "--verify") { const b = args[3].slice(11); if (!w.branches.local.some(([n]) => n === b)) throw new Error("missing"); return "sha\n"; }
      if (args[0] === "rev-list" && args[1].startsWith("refs/heads/")) return w.unpushedBranch[args[1].slice(11)] ? "abc\n" : "";
      if (args[0] === "ls-remote") {
        if (w.lsRemoteFails) throw new Error("fatal: unable to access origin");
        return (w.origin ?? w.branches.remote.map(([n]) => n)).map((n) => `sha${n.length}\trefs/heads/${n}`).join("\n");
      }
      if (args[0] === "push" && w.pushFails) { const bad = args.slice(3).filter((b) => w.pushFails.includes(b)); if (bad.length) throw new Error(`remote ref does not exist: ${bad.join(" ")}`); }
      if (args[0] === "for-each-ref") {
        const list = args[2] === "refs/heads/" ? w.branches.local : w.branches.remote.map(([n, t]) => [`origin/${n}`, t]);
        return list.map(([n, t]) => `${n}\t${t}`).join("\n");
      }
      return "";
    },
    async gh(args) {
      w.calls.gh.push(args.join(" "));
      if (args[1] === "graphql") { // #7046: open PRs by exact head name
        const heads = [...args.join(" ").matchAll(/(h\d+):pullRequests\(headRefName:"([^"]+)",states:OPEN/g)];
        return JSON.stringify({ data: { repository: Object.fromEntries(heads.map(([, k, h]) => [k, { totalCount: w.openPrs.filter((o) => o === h).length }])) } });
      }
      if (args[0] === "issue") { const st = w.issues[args[2]]; if (!st || st === "INVALID") throw new Error("GraphQL: Could not resolve to an issue"); return JSON.stringify({ state: st }); }
      return "";
    },
  };
  return w;
}
const destructive = (w) => [...w.calls.docker, ...w.calls.git.map((g) => g.replace(/ @.*$/, ""))].filter((c) => DESTRUCTIVE.test(c));
const find = (plan, type, id) => plan.items.find((i) => i.type === type && (i.id === id || i.id === resolve(id)));
const old = (ms = 48 * H) => Math.floor((NOW - ms) / 1000);
const dockerTime = (ms) => new Date(ms).toISOString().replace("T", " ").replace(/\.\d+Z$/, " +0000 UTC");
function writeLedger(w, { batch = "b1", lane = "lean-77", pid = 999999, host = HOST, expires = NOW + H, resources = [], repo = null } = {}) {
  const dir = join(w.ledgerRoot, batch); mkdirSync(dir, { recursive: true });
  const path = join(dir, `${repo ? repo.split("/").join("__") + "__" : ""}${lane}.json`);
  writeFileSync(path, JSON.stringify({ v: 1, owner: "core_1", batch, lane, issue: 77, ...(repo ? { repo } : {}), host, pid, created: NOW - 10 * H, expires, resources }));
  return path;
}
const run = async (w, argv) => { let out = ""; const code = await runGc(argv, { probes: w.probes, now: NOW, out: (s) => { out += s; }, err: (s) => { out += s; } }); return { code, out }; };

describe("forgedock gc args (#4180)", () => {
  it("defaults to dry-run, all scopes, 6h; parses --older-than and scope flags; rejects bad input", () => {
    const d = parseGcArgs([]);
    assert.equal(d.apply, false); assert.equal(d.olderThanMs, 6 * H); assert.deepEqual([...d.scopes], GC_SCOPES);
    const a = parseGcArgs(["--apply", "--older-than", "2d", "--docker", "--tmp"]);
    assert.equal(a.apply, true); assert.equal(a.olderThanMs, 48 * H); assert.deepEqual([...a.scopes].sort(), ["docker", "tmp"]);
    assert.equal(parseGcArgs(["--older-than=30m"]).olderThanMs, 30 * 60e3);
    assert.equal(parseDuration("6h"), 6 * H);
    assert.throws(() => parseDuration("soon")); assert.throws(() => parseGcArgs(["--older-than", "-1h"]));
    assert.throws(() => parseGcArgs(["--apply", "--dry-run"])); assert.throws(() => parseGcArgs(["--everything"]));
    assert.equal(parseDockerTime("2026-10-18 10:00:00 +0200 CEST"), Date.parse("2026-10-18T08:00:00Z"));
  });
  it("scope flags restrict the plan to the chosen types", async () => {
    const w = world({ containers: [{ Names: "c1", Labels: "", CreatedAt: dockerTime(NOW - H), Size: "1MB" }] });
    mkdirSync(join(w.wtRoot, "lean-1"));
    const plan = await planGc({ probes: w.probes, scopes: new Set(["docker"]), now: NOW });
    assert.deepEqual([...new Set(plan.items.map((i) => i.type))], ["container"]);
    assert.equal(w.calls.git.length + w.calls.gh.length, 0);
    const r = await run(w, ["--tmp"]);
    assert.doesNotMatch(r.out, /^  container\s/m); assert.match(r.out, /^  tmp\s/m);
  });
  it("bad flags exit 2 without probing anything", async () => {
    const w = world();
    const r = await run(w, ["--nope"]);
    assert.equal(r.code, 2); assert.equal(w.calls.git.length + w.calls.docker.length, 0);
  });
});

describe("forgedock gc docker ownership (#4180)", () => {
  const setup = () => world({
    containers: [
      { Names: "lean7-testpg", Labels: "forgedock.owner=1,forgedock.lane=7", CreatedAt: dockerTime(NOW - 30 * H), Size: "12MB (virtual 300MB)" },
      { Names: "lean8-fresh", Labels: `forgedock.owner=1,forgedock.expires=${Math.floor((NOW + H) / 1000)}`, CreatedAt: dockerTime(NOW - H), Size: "1MB" },
      { Names: "lean9-expired", Labels: `forgedock.owner=1,forgedock.expires=${NOW - H}`, CreatedAt: dockerTime(NOW - H), Size: "1MB" },
      { Names: "sqv-postgres", Labels: "", CreatedAt: dockerTime(NOW - 900 * H), Size: "50MB" },
    ],
    volumes: [
      { Name: "fd_vol", Labels: "forgedock.owner=1", CreatedAt: new Date(NOW - 30 * H).toISOString() },
      { Name: "user_data", Labels: "com.docker.compose.project=sqv", CreatedAt: new Date(NOW - 900 * H).toISOString() },
    ],
  });
  it("dry-run (the default) reports every type with count/size/age and calls nothing destructive", async () => {
    const w = setup();
    const r = await run(w, []);
    assert.equal(r.code, 0);
    assert.deepEqual(destructive(w), []);
    for (const t of ["container", "volume", "worktree", "branch", "tmp", "process"]) assert.match(r.out, new RegExp(`^  ${t}\\s+\\d+\\s+\\S+\\s+\\S+\\s+\\d+\\s+\\d+$`, "m"), t);
    assert.match(r.out, /not owned\s+container .*sqv-postgres/);
    assert.match(r.out, /reclaim\s+container .*lean7-testpg/);
    assert.match(r.out, /run with --apply/);
  });
  it("--apply removes only labelled, stale containers/volumes; unlabelled ones are never touched", async () => {
    const w = setup();
    const r = await run(w, ["--apply", "--docker"]);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(destructive(w).sort(), ["rm -f lean7-testpg", "rm -f lean9-expired", "volume rm fd_vol"]);
    assert.ok(!w.calls.docker.some((c) => /sqv-postgres|user_data|lean8-fresh/.test(c) && /^(rm|volume rm)/.test(c)));
    assert.equal(w.calls.git.length, 0, "--docker scope never touches git");
  });
  it("pool cache volumes (computeshare.cache=1) are reported by the pool-owned reason and never reclaimed (#5757)", async () => {
    const w = world({ volumes: [{ Name: "cs-cache-o_r", Labels: "computeshare.cache=1", CreatedAt: new Date(NOW - 900 * H).toISOString() }] });
    const r = await run(w, ["--apply", "--docker"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /cs-cache-o_r/);
    assert.match(r.out, /pool agent evicts it/);
    assert.deepEqual(destructive(w), []);
  });
  it("docker unavailable degrades to a note, never a failure", async () => {
    const w = setup(); w.dockerDown = true;
    const r = await run(w, ["--apply", "--docker"]);
    assert.equal(r.code, 0); assert.match(r.out, /docker containers unavailable/);
  });
});

describe("forgedock gc simulated lane crash (#4180)", () => {
  it("a dead-owner ledger's resources are reclaimable in dry-run and removed by --apply; the ledger is cleared", async () => {
    const w = world();
    const wt = join(w.wtRoot, "lean-77"); mkdirSync(wt); writeFileSync(join(wt, "f.txt"), "x");
    w.registered.push(wt); w.toplevel[resolve(wt)] = true;
    const runTmp = join(w.tmpRoot, "runs", "77-1"); mkdirSync(runTmp, { recursive: true });
    w.branches.local.push(["feat/issue-77-lean", old()]);
    w.alive.add(4242); w.ppid[4242] = 1; // orphaned builder, re-parented to init
    w.containers.push({ Names: "lean77-pg", Labels: "", CreatedAt: dockerTime(NOW - H), Size: "5MB" }); // unlabelled but ledger-registered
    w.volumes.push({ Name: "lean77-vol", Labels: "" });
    const path = writeLedger(w, { resources: [
      { kind: "worktree", value: wt, registered: NOW - 2 * H }, { kind: "branch", value: "feat/issue-77-lean", registered: NOW - 2 * H },
      { kind: "tmp", value: runTmp, registered: NOW - 2 * H }, { kind: "pid", value: 4242, marker: "claude", registered: NOW - 2 * H },
      { kind: "container", value: "lean77-pg", registered: NOW - H }, { kind: "volume", value: "lean77-vol", registered: NOW - H },
    ] });
    const dry = await run(w, ["--dry-run"]);
    assert.deepEqual(destructive(w), []);
    const plan = await planGc({ probes: w.probes, now: NOW });
    for (const [t, id] of [["worktree", wt], ["branch", "feat/issue-77-lean"], ["tmp", runTmp], ["process", "4242"], ["container", "lean77-pg"], ["volume", "lean77-vol"]]) {
      const it = find(plan, t, id);
      assert.ok(it, `${t} listed`); assert.equal(it.action, "reclaim", `${t}: ${it.reason}`); assert.equal(it.owned, true);
    }
    assert.match(dry.out, /stale ledger lean-77/);

    const r = await run(w, ["--apply"]);
    assert.equal(r.code, 0, r.out);
    const d = destructive(w);
    for (const c of [`worktree remove --force ${resolve(wt)}`, "branch -D feat/issue-77-lean", "rm -f lean77-pg", "volume rm lean77-vol"]) assert.ok(d.includes(c), `${c} in ${d}`);
    assert.deepEqual(w.calls.kill, [[4242, "claude"]]);
    assert.equal(existsSync(runTmp), false);
    assert.ok(w.calls.git.some((g) => g.startsWith("worktree prune")));
    assert.equal(existsSync(path), false, "ledger cleared once every entry is reclaimed");
  });
  describe("pool sandbox (#5422)", () => {
    const poolLedger = (w, over = {}) => writeLedger(w, { resources: [{ kind: "sandbox", value: "fdrsbx-1", provider: "pool", registered: NOW - 2 * H }], ...over });
    // An injected pool transport: destroy and inventory are the router calls gc makes.
    const transport = ({ destroy = () => true, inventory = () => [{ id: "fdrsbx-1", issue: 77 }] } = {}) => {
      const calls = { destroy: [], inventory: 0 };
      return { calls, destroy: async (id) => { calls.destroy.push(id); return destroy(id); }, inventory: async () => { calls.inventory++; return inventory(); } };
    };
    const planned = async (w) => find(await planGc({ probes: w.probes, now: NOW }), "sandbox", "fdrsbx-1");
    it("a stale pool sandbox the router still lists is orphaned: reclaimed (not 'unknown sandbox provider'), destroyed with --apply, ledger released", async () => {
      const w = world(); const t = transport(); w.probes.sandboxTransport = t;
      const path = poolLedger(w);
      const it1 = await planned(w);
      assert.equal(it1.action, "reclaim", it1.reason); assert.match(it1.reason, /orphaned at the pool router/); assert.doesNotMatch(it1.reason, /unknown sandbox provider/);
      const r = await run(w, ["--apply"]);
      assert.equal(r.code, 0, r.out); assert.deepEqual(t.calls.destroy, ["fdrsbx-1"]); assert.equal(existsSync(path), false);
    });
    it("a sandbox the router no longer lists is already gone: no destroy call, ledger entry released", async () => {
      const w = world(); const t = transport({ inventory: () => [] }); w.probes.sandboxTransport = t;
      const path = poolLedger(w);
      const it1 = await planned(w);
      assert.equal(it1.action, "reclaim"); assert.equal(it1.gone, true); assert.match(it1.reason, /already gone at the pool router/);
      assert.equal((await run(w, ["--apply"])).code, 0); assert.deepEqual(t.calls.destroy, []); assert.equal(existsSync(path), false);
    });
    it("a destroy that fails is never a false reclaim: the ledger entry stays and gc exits non-zero", async () => {
      const w = world(); const t = transport({ destroy: () => { throw new Error("router unreachable"); } }); w.probes.sandboxTransport = t;
      const path = poolLedger(w);
      const r = await run(w, ["--apply"]);
      assert.deepEqual(t.calls.destroy, ["fdrsbx-1"]); assert.ok(existsSync(path), r.out); assert.notEqual(r.code, 0);
    });
    it("fail closed: a live list that cannot be fetched (throw, null, malformed) leaves the entry as report, with no destroy", async () => {
      for (const inventory of [() => { throw new Error("HTTP 503"); }, () => null, () => ({ not: "a list" })]) {
        const w = world(); const t = transport({ inventory }); w.probes.sandboxTransport = t;
        const path = poolLedger(w);
        const it1 = await planned(w);
        assert.equal(it1.action, "report"); assert.match(it1.reason, /live list unavailable/);
        const plan = await planGc({ probes: w.probes, now: NOW }); assert.ok(plan.notes.some((n) => /pool live sandbox list unavailable/.test(n)));
        await run(w, ["--apply"]); assert.deepEqual(t.calls.destroy, []); assert.ok(existsSync(path));
      }
    });
    it("fail closed: no reachable pool router (no endpoint, no router config) keeps the entry", async () => {
      const w = world(); w.probes.env = { COMPUTESHARE_CONFIG: join(w.base, "none.json") };
      const path = poolLedger(w);
      assert.equal((await planned(w)).action, "report");
      await run(w, ["--apply"]); assert.ok(existsSync(path));
    });
    it("live-lane protection: a live ledger's pool sandbox is report-only and the router is never asked or called", async () => {
      const w = world(); const t = transport({ inventory: () => [] }); w.probes.sandboxTransport = t; w.alive.add(5000);
      const path = poolLedger(w, { pid: 5000 });
      const r = await run(w, ["--apply"]);
      assert.deepEqual(t.calls.destroy, []); assert.equal(t.calls.inventory, 0); assert.ok(existsSync(path)); assert.match(r.out, /live lane/);
    });
    it("live-lane protection (as #5496): a stale entry whose issue has a live ledger is kept even when the router lists it", async () => {
      const w = world(); const t = transport(); w.probes.sandboxTransport = t; w.alive.add(5000);
      const path = poolLedger(w);
      writeLedger(w, { batch: "b2", lane: "lean-77-resumed", pid: 5000 });
      const it1 = await planned(w);
      assert.equal(it1.action, "report"); assert.match(it1.reason, /issue 77 has a live ledger/);
      await run(w, ["--apply"]); assert.deepEqual(t.calls.destroy, []); assert.ok(existsSync(path));
    });
    it("the real router transport: inventory is GET /agents, destroy is DELETE with the router token bearer; 404 is reclaimed, 500 keeps the entry, a bad /agents keeps it", async () => {
      const cases = [["ok-404", 404, { sandboxes: { "fdrsbx-1": { issue: 77 } } }, false], ["ok-500", 500, { sandboxes: { "fdrsbx-1": { issue: 77 } } }, true], ["gone", 200, { sandboxes: {} }, false], ["bad", 200, { agents: [] }, true]];
      for (const [name, delStatus, agents, kept] of cases) {
        const w = world(); const dir = join(w.base, `router-${name}`); mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "router.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 7777 } }));
        writeFileSync(join(dir, "forgedock.token"), "tok-xyz\n");
        w.probes.env = { COMPUTESHARE_CONFIG: join(dir, "router.json") };
        const seen = []; const realFetch = globalThis.fetch;
        globalThis.fetch = async (url, init) => {
          seen.push([url, init.method, init.headers.authorization]);
          const status = init.method === "DELETE" ? delStatus : 200, body = init.method === "DELETE" ? "" : JSON.stringify(agents);
          return { status, ok: status < 300, text: async () => body, headers: { get: () => null } };
        };
        try {
          const path = poolLedger(w);
          await run(w, ["--apply"]);
          assert.deepEqual(seen[0], ["http://127.0.0.1:7777/agents", "GET", "Bearer tok-xyz"], name);
          if (name === "ok-404" || name === "ok-500") assert.deepEqual(seen[1], ["http://127.0.0.1:7777/sandboxes/fdrsbx-1", "DELETE", "Bearer tok-xyz"], name);
          else assert.equal(seen.length, 1, name);
          assert.equal(existsSync(path), kept, name);
        } finally { globalThis.fetch = realFetch; }
      }
    });
  });
  it("#5535: gc prints the pool entry's disk used, or unknown when the agent does not report it, and never fails", async () => {
    for (const [inv, want] of [[{ id: "fdrsbx-1", issue: 77, disk_used_mb: 512 }, /512\.0M/], [{ id: "fdrsbx-1", issue: 77 }, /unknown/]]) {
      const w = world(); w.probes.sandboxTransport = { destroy: async () => true, inventory: async () => [inv] };
      writeLedger(w, { resources: [{ kind: "sandbox", value: "fdrsbx-1", provider: "pool", registered: NOW - 2 * H }] });
      const r = await run(w, []);
      assert.equal(r.code, 0, r.out); assert.match(r.out.split("\n").find((l) => l.includes("fdrsbx-1")), want);
    }
  });
  it("#4432: a dead-owner repo-keyed ledger (owner__repo__lane.json) is released and removed by --apply", async () => {
    const w = world();
    const runTmp = join(w.tmpRoot, "runs", "77-2"); mkdirSync(runTmp, { recursive: true });
    const path = writeLedger(w, { repo: "acme/widgets", resources: [{ kind: "tmp", value: runTmp, registered: NOW - 2 * H }] });
    assert.match(path, /acme__widgets__lean-77\.json$/);
    const r = await run(w, ["--apply"]);
    assert.equal(r.code, 0, r.out);
    assert.equal(existsSync(runTmp), false);
    assert.equal(existsSync(path), false, "repo-keyed ledger cleared once every entry is reclaimed");
  });
  it("a ledger whose owner is alive on this host (a running lane) is never touched", async () => {
    const w = world();
    w.alive.add(5000); w.alive.add(4243); w.ppid[4243] = 1;
    w.branches.local.push(["feat/issue-78-lean", old()]); w.issues["78"] = "CLOSED";
    const path = writeLedger(w, { lane: "lean-78", pid: 5000, expires: NOW - H, resources: [
      { kind: "pid", value: 4243, registered: NOW }, { kind: "branch", value: "feat/issue-78-lean", registered: NOW },
    ] });
    const r = await run(w, ["--apply"]);
    assert.equal(r.code, 0);
    assert.deepEqual(w.calls.kill, []); assert.deepEqual(destructive(w), []);
    assert.ok(existsSync(path));
  });
  it("a ledger worktree with unpushed work is reported and stays listed", async () => {
    const w = world();
    const wt = join(w.wtRoot, "lean-79"); mkdirSync(wt); writeFileSync(join(wt, "f"), "x");
    w.registered.push(wt); w.toplevel[resolve(wt)] = true; w.unpushed[resolve(wt)] = true;
    const path = writeLedger(w, { lane: "lean-79", resources: [{ kind: "worktree", value: wt, registered: NOW }] });
    await run(w, ["--apply"]);
    assert.deepEqual(destructive(w), []);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).resources.length, 1);
  });
  it("a ledger pid that is not orphaned (parent alive) is never signalled", async () => {
    const w = world();
    w.alive.add(4244); w.ppid[4244] = 3000;
    writeLedger(w, { lane: "lean-80", resources: [{ kind: "pid", value: 4244, registered: NOW }] });
    await run(w, ["--apply", "--processes"]);
    assert.deepEqual(w.calls.kill, []);
  });
});

describe("forgedock gc worktrees (#4180, #4103)", () => {
  it("unregistered leftover lean-*/agent-* dirs are removed; dirs with work, live processes or other names are not", async () => {
    const w = world();
    const mk = (n, files = true) => { const d = join(w.wtRoot, n); mkdirSync(d); if (files) writeFileSync(join(d, "f"), "x"); return d; };
    const leftover = mk("lean-90"); w.toplevel[resolve(leftover)] = true; // clean, pushed, unregistered
    const emptyLeft = mk("agent-abc", false); // empty, git cannot inspect
    const broken = mk("agent-def"); // git cannot inspect, has files: may hold work
    const dirty = mk("lean-91"); w.toplevel[resolve(dirty)] = true; w.dirty[resolve(dirty)] = true;
    const unpushed = mk("lean-92"); w.toplevel[resolve(unpushed)] = true; w.unpushed[resolve(unpushed)] = true;
    const busy = mk("lean-93"); w.toplevel[resolve(busy)] = true; w.procs[resolve(busy)] = [{ pid: 1, cmd: "node" }];
    const other = mk("my-own-wt"); w.toplevel[resolve(other)] = true;
    const stale = mk("agent-old"); w.toplevel[resolve(stale)] = true; w.registered.push(stale);
    const young = mk("lean-94"); w.toplevel[resolve(young)] = true; w.registered.push(young);
    for (const d of [stale]) utimesSync(d, new Date(NOW - 48 * H), new Date(NOW - 48 * H));
    utimesSync(young, new Date(NOW - H), new Date(NOW - H));

    const plan = await planGc({ probes: w.probes, scopes: new Set(["worktrees"]), now: NOW });
    const act = (d) => find(plan, "worktree", d);
    assert.equal(act(leftover).action, "reclaim");
    assert.equal(act(emptyLeft).action, "reclaim");
    assert.equal(act(broken).action, "report"); assert.match(act(broken).reason, /unpushed work/);
    assert.equal(act(dirty).reason, "uncommitted work");
    assert.equal(act(unpushed).reason, "unpushed work");
    assert.equal(act(busy).reason, "live process inside");
    assert.equal(act(other).owned, false);
    assert.equal(act(stale).action, "reclaim");
    assert.equal(act(young).reason, "younger than TTL");

    const r = await applyGc(plan, w.probes);
    assert.equal(r.failed.length, 0, JSON.stringify(r.failed));
    assert.equal(existsSync(leftover), false); assert.equal(existsSync(emptyLeft), false);
    for (const d of [broken, dirty, unpushed, busy, other, young]) assert.ok(existsSync(d), d);
    assert.ok(destructive(w).includes(`worktree remove --force ${resolve(stale)}`));
    assert.ok(w.calls.git.some((g) => g.startsWith("worktree prune")));
  });
});

describe("forgedock gc branches (#4180)", () => {
  it("abandoned lane branches (closed/invalid issue, older than TTL) are deleted; protected, open-PR, young, open-issue and unpushed ones are not", async () => {
    const w = world({
      branches: {
        local: [["main", old()], ["staging", old()], ["milestone/x", old()], ["feat/issue-1-lean", old()], ["feat/issue-6-lean", old()], ["user/topic", old()]],
        remote: [["main", old()], ["staging", old()], ["milestone/x", old()], ["feat/issue-1-lean", old()], ["feat/issue-2-lean", old()], ["feat/issue-3-lean", old()],
          ["feat/issue-4-lean", old(H)], ["feat/issue-5-lean", old()]],
      },
      issues: { 1: "CLOSED", 2: "INVALID", 3: "CLOSED", 4: "CLOSED", 5: "OPEN", 6: "CLOSED" },
      openPrs: ["feat/issue-3-lean"], unpushedBranch: { "feat/issue-6-lean": true },
    });
    const r = await run(w, ["--apply", "--branches"]);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(destructive(w).sort(), ["branch -D feat/issue-1-lean", "push origin --delete feat/issue-1-lean feat/issue-2-lean"]);
    assert.match(r.out, /feat\/issue-3-lean  \(open PR\)/);
    assert.match(r.out, /feat\/issue-6-lean  \(unpushed work\)/);
    assert.ok(!/main|staging|milestone|user\/topic/.test(destructive(w).join(" ")));
  });
  it("when open PRs cannot be listed nothing is deleted", async () => {
    const w = world({ branches: { local: [], remote: [["feat/issue-1-lean", old()]] }, issues: { 1: "CLOSED" } });
    w.probes.gh = async () => { throw new Error("gh: not logged in"); };
    const r = await run(w, ["--apply", "--branches"]);
    assert.deepEqual(destructive(w), []); assert.match(r.out, /cannot verify open PRs/);
  });
});

describe("forgedock gc open PR lookup by head (#7046)", () => {
  const lane = (n) => `feat/issue-${n}-lean`;
  const fixture = () => world({
    branches: { local: [["main", old()], ...[1, 2, 3].map((n) => [lane(n), old()])], remote: Array.from({ length: 120 }, (_, i) => [lane(i + 1), old()]) },
    issues: Object.fromEntries(Array.from({ length: 120 }, (_, i) => [i + 1, "CLOSED"])), openPrs: [lane(2), lane(60), lane(119), "someone/else"],
  });
  it("gives the plan that listing every open PR gave, in batched calls that name only lane branches", async () => {
    const w = fixture(), plan = await planGc({ probes: w.probes, scopes: new Set(["branches"]), now: NOW });
    const listed = new Set(w.openPrs); // the replaced query: every open PR's head name
    for (const it of plan.items.filter((i) => i.type === "branch")) assert.equal(it.reason === "open PR", listed.has(it.branch), it.id);
    assert.equal(plan.items.filter((i) => i.reason === "open PR").length, 4); // 2 local and remote, 60, 119
    const q = w.calls.gh.filter((c) => c.startsWith("api graphql"));
    assert.equal(q.length, 4, "3 local names in one call, 117 more in three"); assert.ok(q.every((c) => !/main|someone/.test(c)));
    assert.ok(!w.calls.gh.some((c) => c.startsWith("pr ")));
  });
  it("a missing answer for one head blocks every unanswered branch", async () => {
    const w = fixture(), gh = w.probes.gh;
    w.probes.gh = async (a) => (a[1] === "graphql" ? (await gh(a)).replace(/"h0":\{"totalCount":\d+\},?/, "") : gh(a));
    const r = await run(w, ["--apply", "--branches"]);
    assert.deepEqual(destructive(w), []); assert.match(r.out, /cannot verify open PRs/);
  });
});

describe("forgedock gc remote branches vs origin (#4361)", () => {
  const lane = (n) => `feat/issue-${n}-lean`;
  const closed = (ns) => Object.fromEntries(ns.map((n) => [n, "CLOSED"]));
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  const pushes = (w) => w.calls.git.map((g) => g.replace(/ @.*$/, "")).filter((c) => c.startsWith("push origin --delete"));
  it("#4361 500 stale tracking refs with 0 on origin: no delete pushes", async () => {
    const ns = range(1, 500);
    const w = world({ branches: { local: [], remote: ns.map((n) => [lane(n), old()]) }, issues: closed(ns), origin: [] });
    const r = await run(w, ["--apply", "--branches"]);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(pushes(w), []);
    assert.ok(!w.calls.gh.some((c) => c.startsWith("issue")), "no issue lookups for refs gone on origin");
    const prunes = w.calls.git.map((g) => g.replace(/ @.*$/, "")).filter((c) => c.startsWith("branch -r -d"));
    assert.equal(prunes.length, 10);
    assert.equal(prunes.flatMap((c) => c.split(" ").slice(3)).length, 500);
    assert.match(r.out, /already gone on origin \(stale tracking ref\)/);
    assert.match(r.out, /gc: reclaimed 500 of 500 item\(s\)/);
  });
  it("a mixed set: deletes are chunked and only branches that exist on origin are pushed", async () => {
    const ns = range(1, 120), live = range(1, 70);
    const w = world({ branches: { local: [], remote: ns.map((n) => [lane(n), old()]) }, issues: closed(ns), origin: ["main", ...live.map(lane)] });
    const r = await run(w, ["--apply", "--branches"]);
    assert.equal(r.code, 0, r.out);
    const p = pushes(w);
    assert.equal(p.length, 2);
    const pushed = p.flatMap((c) => c.split(" ").slice(3));
    assert.ok(p.every((c) => c.split(" ").length - 3 <= 50));
    assert.deepEqual(pushed.sort(), live.map(lane).sort());
    assert.ok(!w.calls.gh.some((c) => /^issue view (7[1-9]|[89]\d|1\d\d) /.test(c)), "gone refs need no issue lookup");
  });
  it("a failed chunk is retried per branch so only the bad branch fails", async () => {
    const ns = range(1, 3);
    const w = world({ branches: { local: [], remote: ns.map((n) => [lane(n), old()]) }, issues: closed(ns), pushFails: [lane(2)] });
    const r = await run(w, ["--apply", "--branches"]);
    assert.equal(r.code, 1, r.out);
    assert.deepEqual(pushes(w), [`push origin --delete ${lane(1)} ${lane(2)} ${lane(3)}`, `push origin --delete ${lane(1)}`, `push origin --delete ${lane(2)}`, `push origin --delete ${lane(3)}`]);
    assert.match(r.out, /failed: branch origin\/feat\/issue-2-lean/);
    assert.match(r.out, /gc: reclaimed 2 of 3 item\(s\)/);
  });
  it("when origin cannot be listed no remote branch is touched", async () => {
    const w = world({ branches: { local: [], remote: [[lane(1), old()]] }, issues: closed([1]), lsRemoteFails: true });
    const r = await run(w, ["--apply", "--branches"]);
    assert.deepEqual(destructive(w), []);
    assert.match(r.out, /cannot verify origin/); assert.match(r.out, /git ls-remote origin failed/);
  });
  it("a deadline defers what has not started; runOwnedGc reports the deferred count", async () => {
    const ns = range(1, 120);
    const w = world({ branches: { local: [], remote: ns.map((n) => [lane(n), old()]) }, issues: closed(ns) });
    const plan = await planGc({ probes: w.probes, scopes: new Set(["branches"]), now: NOW });
    const applied = await applyGc(plan, w.probes, { deadline: 0, now: () => 1 });
    assert.equal(applied.deferred.length, 120); assert.equal(applied.reclaimed.length, 0); assert.deepEqual(pushes(w), []);
    // a clock that passes the budget after the first chunk: 50 reclaimed, 70 deferred
    const w2 = world({ branches: { local: [], remote: ns.map((n) => [lane(n), old()]) }, issues: closed(ns) });
    let t = 0;
    const git = w2.probes.git; w2.probes.git = async (a, o) => { if (a[0] === "push") t += 1000; return git(a, o); };
    const res = await runOwnedGc({ probes: w2.probes, scopes: new Set(["branches"]), now: NOW, budgetMs: 500, clock: () => t });
    assert.equal(res.reclaimed, 50); assert.equal(res.deferred, 70);
    assert.match(hygieneCheck(res.plan, { applied: res.applied }).detail, /70 deferred/);
  });
});

describe("forgedock gc tmp (#4180, #4104 parity)", () => {
  it("run tmp: only marker dirs older than the TTL with a dead owner on this host; runner scratch without a live process", async () => {
    const w = world();
    const runs = join(w.tmpRoot, "runs");
    const mkRun = (n, own) => { const d = join(runs, n); mkdirSync(d, { recursive: true }); if (own) writeFileSync(join(d, ".forge-run-owner"), JSON.stringify(own)); return d; };
    const stale = mkRun("1-a", { issue: 1, pid: 111, host: HOST, created: NOW - 10 * H });
    const young = mkRun("2-b", { issue: 2, pid: 111, host: HOST, created: NOW - H });
    const live = mkRun("3-c", { issue: 3, pid: 222, host: HOST, created: NOW - 10 * H }); w.alive.add(222);
    const foreign = mkRun("4-d", { issue: 4, pid: 111, host: "other", created: NOW - 10 * H });
    const nomark = mkRun("5-e", null);
    const scratch = join(w.tmpRoot, "repo-0e11c8a4", "4100"); mkdirSync(scratch, { recursive: true });
    const busyScratch = join(w.tmpRoot, "repo-0e11c8a4", "4101"); mkdirSync(busyScratch, { recursive: true }); w.procs[resolve(busyScratch)] = [{ pid: 9, cmd: "python" }];
    for (const d of [scratch, busyScratch]) utimesSync(d, new Date(NOW - 10 * H), new Date(NOW - 10 * H));
    writeFileSync(join(w.tmpRoot, "build0.log"), "log");
    const r = await run(w, ["--apply", "--tmp"]);
    assert.equal(r.code, 0, r.out);
    assert.equal(existsSync(stale), false); assert.equal(existsSync(scratch), false);
    for (const d of [young, live, foreign, nomark, busyScratch, join(w.tmpRoot, "build0.log")]) assert.ok(existsSync(d), d);
    assert.match(r.out, /not owned\s+tmp .*build0\.log/);
  });
});

// ---- #4183: forge.yaml hygiene settings, doctor check, near-ceiling predicate, orchestrate hook ----
import { readHygiene, hygieneTtls, hygieneCheck, runOwnedGc, HYGIENE_DEFAULTS } from "../gc.mjs";
import { nearCeiling } from "../lean/admission.mjs";
import { orchestrate } from "../lean/orchestrate.mjs";

describe("forge.yaml hygiene (#4183)", () => {
  it("defaults when absent; block values honoured; invalid values fall back; auto_gc can be disabled", () => {
    const d = tmpDir("hyg-");
    assert.deepEqual(readHygiene(d), { ...HYGIENE_DEFAULTS });
    writeFileSync(join(d, "forge.yaml"), "project:\n  repo: r\nhygiene:\n  container_ttl_hours: 2\n  worktree_ttl_hours: nope\n  tmp_ttl_hours: 1.5\n  delete_merged_branches: false\n  max_host_load_ratio: 3\n  auto_gc: false\n");
    const h = readHygiene(d);
    assert.equal(h.container_ttl_hours, 2); assert.equal(h.worktree_ttl_hours, 24); assert.equal(h.tmp_ttl_hours, 1.5);
    assert.equal(h.delete_merged_branches, false); assert.equal(h.max_host_load_ratio, 0.8); assert.equal(h.auto_gc, false);
    assert.deepEqual(hygieneTtls(h), { container: 2 * H, volume: 2 * H, worktree: 24 * H, branch: 24 * H, tmp: 1.5 * H, process: 1.5 * H });
  });

  it("per-type TTLs: a 10h-old clean worktree is kept under the 24h worktree TTL, reclaimed with --older-than 6h", async () => {
    const w = world();
    const wt = join(w.wtRoot, "lean-9"); mkdirSync(wt); writeFileSync(join(wt, "f"), "x");
    w.registered.push(resolve(wt)); w.toplevel[resolve(wt)] = true;
    utimesSync(wt, new Date(NOW - 10 * H), new Date(NOW - 10 * H));
    let r = await run(w, ["--worktrees"]);
    assert.match(r.out, /TTL docker 6h, worktrees 1d, tmp 6h/);
    assert.match(r.out, /lean-9  \(younger than TTL\)/);
    r = await run(w, ["--worktrees", "--older-than", "6h"]);
    assert.match(r.out, /older than 6h/); assert.match(r.out, /reclaim .*lean-9/);
  });

  it("forge.yaml hygiene is read from the repo: container TTL and delete_merged_branches: false", async () => {
    const w = world({
      containers: [{ Names: "lean1-pg", CreatedAt: dockerTime(NOW - 3 * H), Labels: "forgedock.owner=1", Size: "1kB" }],
      branches: { local: [], remote: [["feat/issue-1-lean", old()]] }, issues: { 1: "CLOSED" },
    });
    writeFileSync(join(w.repo, "forge.yaml"), "hygiene:\n  container_ttl_hours: 2\n  delete_merged_branches: false\n");
    const r = await run(w, ["--apply", "--docker", "--branches"]);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(destructive(w), ["rm -f lean1-pg"]);
    assert.match(r.out, /feat\/issue-1-lean  \(delete_merged_branches: false\)/);
  });

  it("hygiene ignores unrelated unlabelled docker containers (#4962)", async () => {
    const w = world({ containers: [{ Names: "shop-db-1", CreatedAt: dockerTime(NOW - 30 * H), Labels: "com.docker.compose.project=shop", Size: "1kB" }] });
    const c = hygieneCheck(await planGcFor(w));
    assert.equal(c.stale, 0); assert.equal(c.status, "pass");
  });

  it("doctor Resource hygiene check: counts/sizes of owned leftovers, warns on reclaimable and unowned stale; --fix applies", async () => {
    const w = world({
      containers: [
        { Names: "lean1-pg", CreatedAt: dockerTime(NOW - 10 * H), Labels: "forgedock.owner=1", Size: "1kB" },
        { Names: "forgedock-users-db", CreatedAt: dockerTime(NOW - 30 * H), Labels: "", Size: "1kB" },
      ],
    });
    const plan = await planGcFor(w);
    const c = hygieneCheck(plan);
    assert.equal(c.status, "warn"); assert.equal(c.reclaimable, 1); assert.equal(c.stale, 1);
    assert.match(c.detail, /owned: 1 container/); assert.match(c.detail, /1 reclaimable/); assert.match(c.detail, /1 unowned stale \(report only\)/); assert.match(c.detail, /doctor --fix/);
    const res = await runOwnedGc({ probes: w.probes, hygiene: HYGIENE_DEFAULTS, now: NOW });
    assert.equal(res.reclaimed, 1); assert.deepEqual(destructive(w), ["rm -f lean1-pg"]);
    const after = hygieneCheck(res.plan, { applied: res.applied });
    assert.match(after.detail, /reclaimed 1 of 1/);
    const clean = hygieneCheck(await planGcFor(world()));
    assert.equal(clean.status, "pass"); assert.match(clean.detail, /owned: none; 0 reclaimable/);
  });

  it("runOwnedGc never throws", async () => {
    const w = world(); w.probes.git = async () => { throw new Error("boom"); }; w.probes.fs = { readdirSync() { throw new Error("x"); } };
    const r = await runOwnedGc({ probes: w.probes, now: NOW });
    assert.equal(r.reclaimed, 0);
  });
});

async function planGcFor(w) {
  const { planGc: plan } = await import("../gc.mjs");
  return plan({ probes: w.probes, ttlMs: hygieneTtls(), now: NOW });
}

describe("near the admission ceiling (#4183)", () => {
  const host = (o) => ({ loadAvg1: () => o.load ?? 0, cores: () => o.cores ?? 4, memAvailableMb: () => o.mem ?? 64000, tmpPaths: () => ["/t"], freeMb: () => o.tmp ?? 64000 });
  it("true within the ratio of any threshold, false otherwise, on disabled admission or failed probes", async () => {
    const L = { max_load_per_core: 4 }; // load gating is off by default (#4169), so these opt in
    assert.equal(await nearCeiling({ cfg: L, host: host({ load: 13 }) }), true); // 3.25/core >= 0.8*4
    assert.equal(await nearCeiling({ cfg: L, host: host({ load: 12 }) }), false);
    assert.equal(await nearCeiling({ host: host({ load: 400 }) }), false); // no max_load_per_core: load is ignored
    assert.equal(await nearCeiling({ host: host({ mem: 2500 }) }), true); // <= 2048/0.8
    assert.equal(await nearCeiling({ host: host({ tmp: 1200 }) }), true);
    assert.equal(await nearCeiling({ cfg: L, host: host({ load: 13 }), ratio: 1 }), false);
    assert.equal(await nearCeiling({ host: host({ load: 13 }), cfg: { ...L, enabled: false } }), false);
    assert.equal(await nearCeiling({ host: { loadAvg1: () => { throw new Error("x"); }, memAvailableMb: () => NaN } }), false);
    assert.equal(await nearCeiling({}), false);
  });
});

describe("orchestrate beforeAdmit hook (#4183)", () => {
  it("runs before admissions while issues are ready; its errors never stop the batch", async () => {
    let calls = 0;
    const rows = await orchestrate({ issues: [1, 2], parallel: 1, readBody: async () => "", runOne: async () => ({ terminalReason: "merged", pr: 1 }),
      beforeAdmit: async () => { calls++; throw new Error("gc down"); } });
    assert.deepEqual(rows.map((r) => r.outcome), ["merged", "merged"]);
    assert.equal(calls, 2);
  });
});

describe("forgedock gc deps (#4220 dependency cache)", () => {
  it("dry-run reports, --apply reclaims old unlocked snapshots, dead publishers' tmp dirs and dead locks; fresh and locked snapshots stay", async () => {
    const { makeDepCache } = await import("../lean/depcache.mjs");
    const w = world();
    const root = join(w.home, ".forge", "depcache"), rk = join(root, "repo-0e11c8a4");
    const snap = (key, lastUsed) => { const d = join(rk, `npm-${key}`); mkdirSync(join(d, "node_modules", "x"), { recursive: true }); writeFileSync(join(d, "node_modules", "x", "i.js"), "1", { mode: 0o444 }); writeFileSync(join(d, "manifest.json"), JSON.stringify({ created: lastUsed })); writeFileSync(join(d, "last-used"), String(lastUsed)); return d; };
    const oldSnap = snap("a".repeat(16), NOW - 8 * 24 * H), freshSnap = snap("b".repeat(16), NOW - H), lockedSnap = snap("c".repeat(16), NOW - 9 * 24 * H);
    writeFileSync(`${lockedSnap}.lock`, JSON.stringify({ host: HOST, pid: 4242, created: NOW })); w.alive.add(4242);
    const deadTmp = join(rk, `npm-${"d".repeat(16)}.tmp-31337`); mkdirSync(deadTmp, { recursive: true });
    const deadLock = join(rk, `npm-${"e".repeat(16)}.lock`); writeFileSync(deadLock, JSON.stringify({ host: HOST, pid: 31338, created: NOW - H }));
    mkdirSync(join(root, "stores", "pnpm-store"), { recursive: true });
    w.probes.depCache = makeDepCache({ root, exec: async () => "", env: {}, now: () => NOW, host: HOST, alive: (pid) => w.alive.has(Number(pid)) });

    const dry = await run(w, ["--deps"]);
    assert.equal(dry.code, 0, dry.out);
    assert.match(dry.out, /reclaim\s+depcache .*npm-a{16}\s+\(snapshot unused\)/);
    assert.match(dry.out, /report\s+depcache .*npm-c{16}\s+\(locked by a live lane\)/);
    for (const p of [oldSnap, deadTmp, deadLock]) assert.ok(existsSync(p), `dry-run never deletes ${p}`);

    const r = await run(w, ["--apply", "--deps"]);
    assert.equal(r.code, 0, r.out);
    for (const p of [oldSnap, deadTmp, deadLock]) assert.equal(existsSync(p), false, p);
    for (const p of [freshSnap, lockedSnap, join(root, "stores", "pnpm-store")]) assert.ok(existsSync(p), p);
    assert.match(r.out, /gc: reclaimed 3 of 3 item\(s\)/);
  });
});

describe("3-issue batch leaves zero owned leftovers (#4184)", () => {
  // Fake probes whose destructive calls mutate the world, so a second dry-run sees what --apply actually left behind.
  const mutating = (w) => {
    const { docker, git } = w.probes;
    w.probes.docker = async (args) => {
      if (args[0] === "rm") w.containers = w.containers.filter((c) => !args.includes(c.Names));
      if (args[0] === "volume" && args[1] === "rm") w.volumes = w.volumes.filter((v) => !args.includes(v.Name));
      return docker(args);
    };
    w.probes.git = async (args, o) => {
      if (args[0] === "branch" && args[1] === "-D") w.branches.local = w.branches.local.filter(([n]) => n !== args[2]);
      if (args[0] === "worktree" && args[1] === "remove") { const d = resolve(args.at(-1)); w.registered = w.registered.filter((r) => resolve(r) !== d); rmSync(d, { recursive: true, force: true }); }
      return git(args, o);
    };
    return w;
  };
  it("after three crashed lanes, owned GC leaves a dry-run with no owned reclaimable container, volume, worktree, tmp or lane branch; unowned stays", async () => {
    const w = mutating(world());
    w.containers.push({ Names: "sqv-postgres", Labels: "", CreatedAt: dockerTime(NOW - 900 * H), Size: "50MB" });
    for (const n of [101, 102, 103]) {
      const wt = join(w.wtRoot, `lean-${n}`); mkdirSync(wt); writeFileSync(join(wt, "f.txt"), "x");
      w.registered.push(wt); w.toplevel[resolve(wt)] = true;
      const runTmp = join(w.tmpRoot, "runs", `${n}-1`); mkdirSync(runTmp, { recursive: true });
      w.branches.local.push([`feat/issue-${n}-lean`, old()]); w.issues[n] = "CLOSED";
      w.containers.push({ Names: `lean${n}-pg`, Labels: `forgedock.owner=1,forgedock.lane=${n}`, CreatedAt: dockerTime(NOW - 30 * H), Size: "5MB" });
      w.volumes.push({ Name: `lean${n}-vol`, Labels: "forgedock.owner=1", CreatedAt: new Date(NOW - 30 * H).toISOString() });
      writeLedger(w, { lane: `lean-${n}`, resources: [
        { kind: "worktree", value: wt, registered: NOW - 2 * H }, { kind: "branch", value: `feat/issue-${n}-lean`, registered: NOW - 2 * H },
        { kind: "tmp", value: runTmp, registered: NOW - 2 * H }, { kind: "container", value: `lean${n}-pg`, registered: NOW - H },
        { kind: "volume", value: `lean${n}-vol`, registered: NOW - H },
      ] });
    }
    const before = await planGc({ probes: w.probes, now: NOW });
    const OWNED = new Set(["container", "volume", "worktree", "tmp", "branch"]);
    const reclaimable = (p) => p.items.filter((i) => OWNED.has(i.type) && i.owned && i.action === "reclaim");
    assert.equal(reclaimable(before).length, 15, "5 owned resources per lane before GC");

    const r = await runOwnedGc({ probes: w.probes, now: NOW });
    assert.equal(r.applied.failed.length, 0, JSON.stringify(r.applied.failed));

    const dry = await run(w, ["--dry-run"]);
    assert.equal(dry.code, 0, dry.out);
    const after = await planGc({ probes: w.probes, now: NOW });
    assert.deepEqual(reclaimable(after).map((i) => `${i.type}:${i.id}`), []);
    assert.deepEqual(after.items.filter((i) => OWNED.has(i.type) && i.owned).map((i) => `${i.type}:${i.id}`), [], "no owned resource of a finished lane remains");
    assert.ok(w.containers.some((c) => c.Names === "sqv-postgres"), "unowned container is never touched");
  });
  it("a CPU-bound lint/test phase alone does not trip the default admission ceiling (load gating off, #4169)", async () => {
    const { checkAdmission, ADMISSION_DEFAULTS } = await import("../lean/admission.mjs");
    assert.equal(ADMISSION_DEFAULTS.max_load_per_core, null);
    const busy = { loadAvg1: () => 64, cores: () => 4, memAvailableMb: () => 8 * 1024, tmpPaths: () => ["/t"], freeMb: () => 20 * 1024 }; // 16/core on a 4c/16G host
    assert.deepEqual(await checkAdmission({ host: busy }), { ok: true, reasons: [], detail: "" });
    assert.equal(await nearCeiling({ host: busy }), false);
  });
});

import { diskLow, nearCeiling as nearCeiling5421 } from "../lean/admission.mjs";
import { guardHeavyDisk, markOwned } from "../lean/effects.mjs";
import { hygieneCheck as hygieneCheck5421 } from "../gc.mjs";

describe("scheduled and disk-pressure hygiene, wider ownership (#5421)", () => {
  const owned = (n) => ({ Names: n, Labels: "", CreatedAt: dockerTime(NOW - 30 * H), Size: "1MB" });
  it("readHygiene: schedule and min_free_gb, invalid values fall back", () => {
    const d = tmpDir("hyg5421-");
    writeFileSync(join(d, "forge.yaml"), "hygiene:\n  schedule: 6h\n  min_free_gb: 12\n");
    assert.deepEqual([readHygiene(d).schedule, readHygiene(d).min_free_gb], ["6h", 12]);
    writeFileSync(join(d, "forge.yaml"), "hygiene:\n  schedule: soon\n  min_free_gb: -3\n");
    assert.deepEqual([readHygiene(d).schedule, readHygiene(d).min_free_gb], ["", HYGIENE_DEFAULTS.min_free_gb]);
  });

  it("disk pressure through the injected host probe: nearCeiling and diskLow", async () => {
    const host = (mb) => ({ memAvailableMb: () => 99999, freeMb: async () => mb, hygienePaths: () => ["/wt", "/forge"], tmpPaths: () => [] });
    assert.equal((await diskLow({ host: host(3000), minFreeGb: 5 })).low, true);
    assert.equal((await diskLow({ host: host(9000), minFreeGb: 5 })).low, false);
    assert.equal((await diskLow({ host: host(3000), minFreeGb: null })).low, false);
    assert.equal(await nearCeiling5421({ host: host(3000), minFreeGb: 5 }), true);
    assert.equal(await nearCeiling5421({ host: host(9000), minFreeGb: 5 }), false);
    assert.equal(await nearCeiling5421({ host: host(3000) }), false); // threshold unset: unchanged behaviour
    assert.equal((await diskLow({ host: { freeMb: async () => { throw new Error("x"); }, hygienePaths: () => ["/a"] }, minFreeGb: 5 })).low, false);
  });

  it("guardHeavyDisk: runs gc, then refuses the heavy step while the disk is still low", async () => {
    let mb = 1000, gcRuns = 0, acquired = 0;
    const heavy = { acquire: async () => { acquired++; return { release() {} }; } };
    const host = { freeMb: async () => mb, hygienePaths: () => ["/wt"] };
    const g = guardHeavyDisk(heavy, { host, minFreeGb: () => 5, gc: async () => { gcRuns++; } });
    await assert.rejects(g.acquire({}), (e) => e.code === "DISK_LOW");
    assert.equal(gcRuns, 1); assert.equal(acquired, 0);
    const g2 = guardHeavyDisk(heavy, { host, minFreeGb: () => 5, gc: async () => { mb = 20000; } });
    await g2.acquire({});
    assert.equal(acquired, 1);
  });

  it("hygieneCheck warns on low free disk and shows the owned reclaimable bytes", async () => {
    const w = world({ containers: [{ ...owned("lean3-pg"), Labels: "forgedock.owner=1" }] });
    const plan = await planGc({ probes: w.probes, now: NOW });
    const c = hygieneCheck5421(plan, { disk: { freeGb: 2.7, minFreeGb: 5 } });
    assert.equal(c.status, "warn"); assert.equal(c.lowDisk, true);
    assert.match(c.detail, /free disk 2\.7 GB < 5 GB.*owned reclaimable/);
    assert.equal(hygieneCheck5421(plan, { disk: { freeGb: 50, minFreeGb: 5 } }).lowDisk, false);
  });

  it("lane compose volumes are owned by project name; foreign compose volumes stay not owned", async () => {
    const w = world({ volumes: [
      { Name: "lane_data", Labels: "com.docker.compose.project=forgedock-lane-42", CreatedAt: new Date(NOW - 30 * H).toISOString() },
      { Name: "shop_data", Labels: "com.docker.compose.project=shop", CreatedAt: new Date(NOW - 900 * H).toISOString() },
    ] });
    const r = await run(w, ["--apply", "--docker"]);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(destructive(w), ["volume rm lane_data"]);
  });

  it("lane compose resources of a live lane are kept; stale and exited ones are reclaimed (#5496)", async () => {
    const lane = (name, issue, extra = {}) => ({ Names: name, CreatedAt: dockerTime(NOW - 30 * H), Labels: `com.docker.compose.project=forgedock-lane-${issue}`, Size: "1kB", State: "exited", ...extra });
    const w = world({
      containers: [lane("a-db-1", 77), lane("b-db-1", 88, { State: "running" }), lane("b-redis-1", 88), lane("c-db-1", 99)],
      volumes: [
        { Name: "b_data", Labels: "com.docker.compose.project=forgedock-lane-88", CreatedAt: new Date(NOW - 30 * H).toISOString() },
        { Name: "c_data", Labels: "com.docker.compose.project=forgedock-lane-99", CreatedAt: new Date(NOW - 30 * H).toISOString() },
        { Name: "a_data", Labels: "com.docker.compose.project=forgedock-lane-77", CreatedAt: new Date(NOW - 30 * H).toISOString() },
      ],
    });
    w.alive.add(4242);
    writeLedger(w, { pid: 4242 }); // issue 77, owner alive
    const r = await run(w, ["--apply", "--docker"]);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(destructive(w).sort(), ["rm -f c-db-1", "volume rm c_data"]);
  });

  it("legacy .forge/worktrees dirs: reclaimed only when clean and on a remote; unpushed, dirty or marker-less ones are kept", async () => {
    const w = world();
    const legacy = join(w.repo, ".forge", "worktrees");
    w.probes.legacyWorktreeRoot = legacy;
    const mk = (n, { top = true, dirty = false, unpushed = false } = {}) => {
      const d = join(legacy, n); mkdirSync(d, { recursive: true }); writeFileSync(join(d, "f"), "x");
      utimesSync(d, new Date(NOW - 40 * 24 * H), new Date(NOW - 40 * 24 * H));
      w.toplevel[resolve(d)] = top; w.dirty[resolve(d)] = dirty; w.unpushed[resolve(d)] = unpushed;
      return d;
    };
    const clean = mk("orch-1"), dirty = mk("fix-2", { dirty: true }), ahead = mk("recovery-3", { unpushed: true }), plain = mk("orch-4", { top: false });
    const r = await run(w, ["--apply", "--worktrees"]);
    assert.equal(r.code, 0, r.out);
    assert.equal(existsSync(clean), false);
    for (const d of [dirty, ahead, plain]) assert.equal(existsSync(d), true, d);
    assert.match(r.out, /orch-4  \(legacy orchestrator dir, cannot inspect\)/);
  });

  it("marked scratch dirs at the top of ~/.forge/tmp follow the run-dir rule; unmarked ones are only reported", async () => {
    const w = world();
    const mk = (n, pid) => { const d = join(w.tmpRoot, n); mkdirSync(d); writeFileSync(join(d, "f"), "x"); if (pid) { writeFileSync(join(d, ".forge-run-owner"), JSON.stringify({ pid, host: HOST, created: NOW - 12 * H })); } return d; };
    const stale = mk("forge-gh-cache-a", 111), live = mk("forge-gh-cache-b", 222), bare = mk("wt-abc");
    w.alive.add(222);
    const r = await run(w, ["--apply", "--tmp"]);
    assert.equal(r.code, 0, r.out);
    assert.equal(existsSync(stale), false); assert.equal(existsSync(live), true); assert.equal(existsSync(bare), true);
  });

  it("markOwned writes the owner marker gc reads", () => {
    const d = tmpDir("mark-"); markOwned(d, { now: () => 5, host: "h" });
    const own = JSON.parse(readFileSync(join(d, ".forge-run-owner"), "utf8"));
    assert.equal(own.created, 5); assert.equal(own.host, "h"); assert.equal(own.pid, process.pid);
  });
});

import { poolDiskCheck } from "../gc.mjs";
import { remoteTransportFor } from "../lean/execution.mjs";
describe("pool agent disk (#5535)", () => {
  it("poolDiskCheck warns below min_free_gb, says unknown when absent, passes otherwise", () => {
    const w = poolDiskCheck([{ name: "a", disk_free_gb: 2 }, { name: "b", disk_free_gb: null }], 5);
    assert.equal(w.status, "warn"); assert.match(w.detail, /a 2\.0 GB free < 5 GB/); assert.match(w.detail, /b free disk unknown/);
    assert.equal(poolDiskCheck([{ name: "a", disk_free_gb: 20 }], 5).status, "pass");
    assert.equal(poolDiskCheck([{ name: "a", disk_free_gb: 1 }], 0).status, "pass");
    assert.equal(poolDiskCheck([{ name: "b", disk_free_gb: null }], 5).status, "pass");
  });
  it("transport inventory/agentDisk read the optional fields; a malformed answer throws", async () => {
    const mk = (data) => remoteTransportFor({ provider: "pool", endpoint: "http://r:1" }, { env: { COMPUTESHARE_TOKEN: "t" }, credentials: () => "t", fetchFn: async () => new Response(JSON.stringify(data), { status: 200 }) });
    const t = mk({ agents: [{ name: "a", disk_free_gb: 7.5 }, { name: "old" }], sandboxes: { s1: { issue: 1, disk_used_mb: 9 }, s2: { issue: 2 } } });
    assert.deepEqual(await t.agentDisk(), [{ name: "a", disk_free_gb: 7.5 }, { name: "old", disk_free_gb: null }]);
    assert.deepEqual((await t.inventory()).map((x) => x.disk_used_mb), [9, null]);
    await assert.rejects(mk({ sandboxes: {} }).agentDisk(), /malformed/);
  });
});

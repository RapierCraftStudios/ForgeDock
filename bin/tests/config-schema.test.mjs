import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateForgeYaml, scanKeys, TOP_LEVEL, CLOSED } from "../config-schema.mjs";
import { parseForgeYaml } from "../forge-utils.mjs";
import { parseDesignConfig, designOn } from "../lean/design-gate.mjs";
import { parsePagesConfig } from "../lean/pagegate.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BASE = 'project:\n  owner: "o"\n  repo: "r"\npaths:\n  root: "/x"\nbranches:\n  default: "main"\n';
const codes = (t, o) => validateForgeYaml(t, o).map((f) => `${f.code}:${f.key}`);

describe("validateForgeYaml (#5315)", () => {
  it("accepts a clean config", () => {
    assert.deepEqual(validateForgeYaml(BASE + "verification:\n  ci_local:\n    mode: blocking\n    extra_commands:\n      - \"make lint\"\n"), []);
  });
  it("flags an unknown top-level key, naming it", () => {
    const f = validateForgeYaml(BASE + "verifcation:\n  x: 1\n");
    assert.equal(f.length, 1);
    assert.equal(f[0].level, "error");
    assert.match(f[0].message, /verifcation/);
  });
  it("accepts the documented pages block (#7016), and still flags a section nothing reads", () => {
    const pages = 'pages:\n  design_only:\n    - "web/src/app/**/page.tsx"\n  capture: "npx forgedock capture-pages"\n';
    assert.deepEqual(validateForgeYaml(BASE + pages), []);
    assert.deepEqual(codes(BASE + "community:\n  x: 1\n"), ["unknown-key:community"]);
  });
  it("flags an unknown ci_local child (a typo'd extra_commands would be silent otherwise)", () => {
    assert.deepEqual(codes(BASE + "verification:\n  ci_local:\n    extra_command:\n      - x\n"), ["unknown-key:verification.ci_local.extra_command"]);
  });
  it("flags a key the active path ignores, and not on the path that reads it", () => {
    const t = BASE + "engine:\n  path: full\nverify:\n  mode: ci\n";
    assert.deepEqual(codes(t), ["ignored-on-path:verify"]);
    assert.deepEqual(codes(t, { path: "core" }), []);
    assert.deepEqual(codes(BASE + "verify:\n  mode: ci\n"), []);
  });
  it("accepts the per-issue cap (#7033) and flags a limit that is not above zero", () => {
    assert.deepEqual(validateForgeYaml(BASE + "orchestration:\n  max_usd_per_issue: 12.5\n  max_reviews_per_issue: 30\n"), []);
    assert.deepEqual(codes(BASE + "orchestration:\n  max_usd_per_issue: 0\n  max_reviews_per_issue: 2.5\n").sort(), ["wrong-type:orchestration.max_reviews_per_issue", "wrong-type:orchestration.max_usd_per_issue"]);
  });
  it("flags wrong types", () => {
    const t = BASE + "verification:\n  ci_local:\n    extra_commands: make lint\n    max_parallel: many\n    mode: sometimes\n";
    assert.deepEqual(codes(t).sort(), ["wrong-type:verification.ci_local.extra_commands", "wrong-type:verification.ci_local.max_parallel", "wrong-type:verification.ci_local.mode"]);
    assert.deepEqual(codes(BASE + "engine:\n  path: sideways\n"), ["wrong-type:engine.path"]);
  });
  it("warns on a deprecated alias", () => {
    const f = validateForgeYaml(BASE + "pipeline:\n  token_budget_per_batch: 5\n");
    assert.deepEqual(f.map((x) => x.level), ["warn"]);
    assert.match(f[0].message, /orchestration\.cascade\.token_budget/);
  });
  it("ignores comments, block scalars and list items", () => {
    const t = BASE + "# note\nreview:\n  context: |\n    bogus: not a key\n  other: 1\n";
    assert.deepEqual(validateForgeYaml(t), []);
    assert.equal(scanKeys(t).has("review.bogus"), false);
  });
  it("registry covers every top-level section documented in docs/CONFIG.md", () => {
    const docs = readFileSync(join(root, "docs/CONFIG.md"), "utf8");
    const missing = new Set();
    for (const h of docs.matchAll(/^## (.+)$/gm)) {
      if (!/\((REQUIRED|OPTIONAL)\)/.test(h[1])) continue;
      for (const m of h[1].matchAll(/`([a-z_]+)(?:\.[a-z_.]+)?`/g)) if (!TOP_LEVEL.includes(m[1])) missing.add(m[1]);
    }
    assert.deepEqual([...missing], [], `documented sections missing from TOP_LEVEL: ${[...missing].join(", ")}`);
  });
});

/** Index just past the ")" that closes the "(" at `open`. */
function closeParen(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")" && --depth === 0) return i + 1;
  }
  return src.length;
}

/** Top-level forge.yaml keys a source text reads: `parseForgeYaml(...)?.key`, `v = parseForgeYaml(...)` then `v.key` in the same top-level block, `forgeYaml.key`, `readYamlMap|List(cwd, "key", ...)`. */
function topLevelReads(src) {
  const keys = new Set();
  const collect = (text, re) => { for (const m of text.matchAll(re)) keys.add(m[1]); };
  collect(src, /\breadYaml(?:Map|List)\(\s*\w+,\s*"([a-z_]+)"/g);
  collect(src, /(?<![\w.$])forgeYaml\??\.([a-z_]+)\b(?!\()/g);
  for (const call of src.matchAll(/\bparseForgeYaml\(/g)) {
    const end = closeParen(src, call.index + call[0].length - 1);
    const direct = /^\s*\??\.([a-z_]+)\b/.exec(src.slice(end, end + 80));
    if (direct) { keys.add(direct[1]); continue; }
    const name = /(\w+)\s*=\s*$/.exec(src.slice(Math.max(0, call.index - 60), call.index))?.[1];
    if (!name) continue;
    const stop = src.indexOf("\n}", end);
    collect(src.slice(end, stop < 0 ? src.length : stop), new RegExp(`(?<![\\w.$])${name}\\??\\.([a-z_]+)\\b(?!\\()`, "g"));
  }
  return keys;
}

describe("engine reads vs TOP_LEVEL (#7016)", () => {
  const reads = new Map(); // key -> first file that reads it
  for (const f of readdirSync(join(root, "bin"), { recursive: true }).map(String).sort()) {
    if (!f.endsWith(".mjs") || f.endsWith(".test.mjs") || /(^|[\\/])(tests|node_modules)[\\/]/.test(f)) continue;
    for (const k of topLevelReads(readFileSync(join(root, "bin", f), "utf8"))) if (!reads.has(k)) reads.set(k, `bin/${f}`);
  }
  it("the scan sees each way the engine reads a section", () => {
    for (const k of ["pages", "docs", "host", "freeze", "nightly", "milestone", "learned"]) assert.ok(reads.has(k), `scan no longer finds the read of "${k}"`);
  });
  it("every top-level key the engine reads is in TOP_LEVEL", () => {
    const missing = [...reads].filter(([k]) => !TOP_LEVEL.includes(k)).map(([k, f]) => `${k} (${f})`);
    assert.deepEqual(missing, [], `read by the engine but reported as unknown keys: ${missing.join(", ")}`);
  });
  it("TOP_LEVEL keeps main's pages key and staging's keys once each after the main sync (#7039)", () => {
    for (const k of ["pages", "outcome_class", "docs", "launch_surfaces", "recurrence", "host", "nightly", "budget", "freeze", "plan", "classify", "risk", "forces", "milestone"]) assert.equal(TOP_LEVEL.filter((x) => x === k).length, 1, `${k} must appear exactly once in TOP_LEVEL`);
    assert.equal(new Set(TOP_LEVEL).size, TOP_LEVEL.length, "TOP_LEVEL has a duplicate key");
  });
  it("accepts pages with design_only and capture, in block and flow form", () => {
    assert.deepEqual(validateForgeYaml(BASE + 'pages:\n  design_only: ["web/app/**/page.tsx"]\n  capture: "npx forgedock capture-pages"\n'), []);
    assert.deepEqual(validateForgeYaml(BASE + 'pages: { design_only: ["web/app/**/page.tsx"], capture: "npx forgedock capture-pages" }\n'), []);
  });
});

describe("ci.tests block (#5710)", () => {
  it("accepts the documented keys", () => {
    const t = BASE + 'ci:\n  mode: auto\n  tests:\n    selection: shadow\n    suites:\n      - "db/** => tests/integration/**"\n    ignore: ["**/*.md"]\n    graduate_after: 50\n    shards: 4\n    quarantine: report\n';
    assert.deepEqual(validateForgeYaml(t), []);
  });
  it("flags an unknown key and wrong types (a typo'd selection would silently stay off)", () => {
    assert.deepEqual(codes(BASE + "ci:\n  tests:\n    mode: shadow\n"), ["unknown-key:ci.tests.mode"]);
    assert.deepEqual(codes(BASE + "ci:\n  tests:\n    selection: on\n    shards: many\n    suites: all\n    quarantine: skip\n").sort(),
      ["wrong-type:ci.tests.quarantine", "wrong-type:ci.tests.selection", "wrong-type:ci.tests.shards", "wrong-type:ci.tests.suites"]);
  });
});

describe("ci.tiers block (#6373)", () => {
  it("accepts the documented keys beside ci.tests and ci.budget", () => {
    const t = BASE + "ci:\n  tiers:\n    pre_merge: [ci.yml]\n    post_merge:\n      - ci.yml\n    release: [publish.yml]\n    nightly: [e2e.yml]\n  tests:\n    selection: shadow\n";
    assert.deepEqual(validateForgeYaml(t), []);
  });
  it("flags an unknown tier and a non-list value", () => {
    assert.deepEqual(codes(BASE + "ci:\n  tiers:\n    premerge: [ci.yml]\n"), ["unknown-key:ci.tiers.premerge"]);
    assert.deepEqual(codes(BASE + "ci:\n  tiers:\n    pre_merge: ci.yml\n"), ["wrong-type:ci.tiers.pre_merge"]);
  });
});

describe("ci.tiers documentation (#6373)", () => {
  it("docs/CONFIG.md and forge.yaml.example name every closed ci.tiers key", () => {
    const docs = readFileSync(join(root, "docs/CONFIG.md"), "utf8");
    const example = readFileSync(join(root, "forge.yaml.example"), "utf8");
    assert.match(docs, /^### `ci\.tiers`/m);
    for (const k of CLOSED["ci.tiers"]) {
      assert.ok(docs.includes("`" + k + "`"), `docs/CONFIG.md misses ${k}`);
      assert.match(example, new RegExp(`^#     ${k}: \\[`, "m"));
    }
  });
});

describe("ci.budget block (#5760)", () => {
  it("accepts the four keys beside the #5278 ci keys", () => {
    assert.deepEqual(validateForgeYaml(BASE + "ci:\n  mode: auto\n  budget:\n    max_workflows: 12\n    max_ci_jobs: 40\n    monthly_minutes: 50000\n    shared_regression_job: regression\n"), []);
  });
  it("flags an unknown key and a non-number max", () => {
    assert.deepEqual(codes(BASE + "ci:\n  budget:\n    max_jobs: 3\n    max_workflows: many\n").sort(), ["unknown-key:ci.budget.max_jobs", "wrong-type:ci.budget.max_workflows"]);
  });
});

describe("gate.required_checks type (#5504)", () => {
  it("accepts block and flow lists, flags a scalar", () => {
    assert.deepEqual(codes(BASE + 'gate:\n  required_checks:\n    - "CI"\n'), []);
    assert.deepEqual(codes(BASE + 'gate:\n  required_checks: ["CI", "lint"]\n'), []);
    assert.deepEqual(codes(BASE + "gate:\n  required_checks: CI\n").sort(), ["list-not-array:gate.required_checks", "wrong-type:gate.required_checks"]);
  });
});

describe("list-not-array warning (#5504)", () => {
  it("is silent when lists parse to arrays", () => {
    assert.deepEqual(codes(BASE + 'gate:\n  required_checks:\n    - "CI"\n'), []);
    assert.deepEqual(codes(BASE + 'gate:\n  required_checks: ["CI"]\n'), []);
  });
  it("warns, at warn level, when a list-valued key parses to a non-array", () => {
    const f = validateForgeYaml(BASE + "gate:\n  - CI\n");
    assert.deepEqual(f.map((x) => `${x.level}:${x.code}:${x.key}`), ["warn:list-not-array:gate"]);
    assert.ok(validateForgeYaml(BASE + "gate:\n  required_checks: CI\n").some((x) => x.code === "list-not-array"));
  });
  it("types orchestration.merge_train as off|on (#5836)", () => {
    assert.deepEqual(validateForgeYaml(BASE + "orchestration:\n  merge_train: on\n"), []);
    assert.deepEqual(validateForgeYaml(BASE + "orchestration:\n  merge_train: off\n"), []);
    assert.deepEqual(codes(BASE + "orchestration:\n  merge_train: maybe\n"), ["wrong-type:orchestration.merge_train"]);
  });

  it("types orchestration.merge_train_batch as an integer >= 1 (#5837)", () => {
    assert.deepEqual(validateForgeYaml(BASE + "orchestration:\n  merge_train_batch: 4\n"), []);
    for (const v of ["0", "-2", "1.5", "many"]) assert.deepEqual(codes(BASE + `orchestration:\n  merge_train_batch: ${v}\n`), ["wrong-type:orchestration.merge_train_batch"], v);
  });

  it("orchestration.stacking (#5831) accepts off|plan|full and rejects another value", () => {
    for (const v of ["off", "plan", "full"]) assert.deepEqual(validateForgeYaml(BASE + `orchestration:\n  stacking: ${v}\n`), [], v);
    assert.ok(codes(BASE + "orchestration:\n  stacking: yes\n").length > 0);
  });
});

describe("ci.budget tier ceilings (#6377)", () => {
  it("accepts per-tier ceilings and the auto-approve threshold", () => {
    assert.deepEqual(validateForgeYaml(BASE + "ci:\n  budget:\n    pre_merge_minutes: 100\n    nightly_minutes: 500\n    auto_approve_minutes: 20\n"), []);
  });
  it("flags a non-number ceiling", () => {
    assert.deepEqual(codes(BASE + "ci:\n  budget:\n    release_minutes: lots\n"), ["wrong-type:ci.budget.release_minutes"]);
  });
});

describe("flow.mode (#6721)", () => {
  it("accepts a known mode and rejects an unknown one", () => {
    assert.deepEqual(validateForgeYaml(BASE + "flow:\n  mode: shadow\n"), []);
    assert.ok(codes(BASE + "flow:\n  mode: maybe\n").length > 0);
    assert.ok(codes(BASE + "flow:\n  bogus: 1\n").length > 0);
  });
});

describe("design.require_visual_check without a capture command (#6995)", () => {
  const DESIGN = 'design:\n  routes:\n    - "web/app/**/page.tsx"\n', CAPTURE = '  capture: "forgedock capture-pages --cwd web"\n';
  const found = (yaml) => validateForgeYaml(BASE + yaml).map((f) => `${f.level}:${f.code}:${f.key}`);
  const WARN = ["warn:visual-check-without-capture:pages.capture"];
  it("warns when screenshots are required and no capture command is in effect", () => {
    assert.deepEqual(found(DESIGN), WARN, "require_visual_check defaults to true");
    assert.deepEqual(found(DESIGN + "  require_visual_check: true\n"), WARN);
    assert.deepEqual(found(DESIGN + 'pages:\n  design_only: ["web/app/**/page.tsx"]\n'), WARN, "a pages block without capture");
    assert.deepEqual(found(DESIGN + "pages:\n  enabled: false\n" + CAPTURE), WARN, "the engine ignores capture when pages is off");
  });
  it("is silent with a capture command, with the check off, or without gated routes", () => {
    assert.deepEqual(found(DESIGN + "pages:\n" + CAPTURE), []);
    assert.deepEqual(found(DESIGN + "  require_visual_check: false\n"), []);
    assert.deepEqual(found("design:\n  gate: advisory\n"), []);
    assert.deepEqual(found(""), []);
  });
  it("agrees with the parsers the lane uses, for every way to write the keys", () => {
    const routes = ["", "  routes: []\n", '  routes: ["web/app/**/page.tsx"]\n', '  routes:\n    - "web/app/**/page.tsx"\n', '  routes: "web/app/**/page.tsx"\n'];
    const checks = ["", ...["true", "false", "yes", "no", "on", "off", "1", "0", '""', '"true"', "false # by hand"].map((v) => `  require_visual_check: ${v}\n`)];
    const pages = ["", ...["", "  enabled: false\n", "  enabled: true\n"].flatMap((e) => ["", '  capture: ""\n', CAPTURE].map((c) => `pages:\n  viewports: [390]\n${e}${c}`))];
    let warned = 0, silent = 0;
    for (const r of routes) for (const c of checks) for (const p of pages) {
      const yaml = `design:\n  gate: blocking\n${r}${c}${p}`, y = parseForgeYaml(BASE + yaml), d = parseDesignConfig(y.design);
      const want = designOn(d) && d.requireVisual && !parsePagesConfig(y.pages, { hasAppPages: true })?.capture;
      assert.equal(found(yaml).includes(WARN[0]), Boolean(want), yaml);
      want ? warned++ : silent++;
    }
    assert.ok(warned > 20 && silent > 20);
  });
});

describe("holds block (#7073)", () => {
  it("accepts auto_expire as a boolean and flags another value or key", () => {
    assert.deepEqual(validateForgeYaml("holds:\n  auto_expire: false\n"), []);
    assert.equal(validateForgeYaml("holds:\n  auto_expire: never\n")[0]?.code, "wrong-type");
    assert.deepEqual(validateForgeYaml("holds: # why\n  auto_expire: false\n"), []);
    for (const y of ["holds: { auto_expire: never }\n", "holds: false\n"]) assert.equal(validateForgeYaml(y)[0]?.key, "holds", y);
    assert.equal(validateForgeYaml("holds:\n  expire_hours: 0\n")[0]?.code, "unknown-key");
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { detectDisabledDefaults, dependenciesOf, disabledDepReqs, isProdConfigPath, scanProdDisabled } from "./proddefault.mjs";

const prod = { path: "docker-compose.prod.yml", text: "services:\n  api:\n    environment:\n      ARTIFACT_STORAGE_BACKEND: ${ARTIFACT_STORAGE_BACKEND:-disabled}\n      LOG_LEVEL: ${LOG_LEVEL:-info}\n" };
const netcup = { path: "deploy/docker-compose.netcup.yml", text: "    environment:\n      - ARTIFACT_STORAGE_BACKEND=${ARTIFACT_STORAGE_BACKEND:-disabled}\n      - PASSKEY_CONFIRM=off\n  # OLD_FLAG: disabled\n" };
const env = { path: ".env.production", text: "PHONE_HANDOFF=false\nPORT=8080\n" };
const values = { path: "charts/app/values.yaml", text: "env:\n  AGENT_MIRROR: \"disabled\"\n" };
const code = { path: "src/artifacts/store.py", text: "backend = os.environ['ARTIFACT_STORAGE_BACKEND']\n" };

describe("proddefault (#6497)", () => {
  it("flags ARTIFACT_STORAGE_BACKEND:-disabled on the AlterLab #39817 fixture", () => {
    const d = detectDisabledDefaults([prod, netcup]);
    assert.deepEqual(d.filter((x) => x.var === "ARTIFACT_STORAGE_BACKEND").map((x) => [x.file, x.value]), [["docker-compose.prod.yml", "disabled"], ["deploy/docker-compose.netcup.yml", "disabled"]]);
    const deps = dependenciesOf([code], d);
    assert.equal(deps.length, 1);
    assert.deepEqual([deps[0].var, deps[0].readBy], ["ARTIFACT_STORAGE_BACKEND", "src/artifacts/store.py"]);
  });
  it("covers env files, yaml values and plain assignments across ecosystems", () => {
    const vars = detectDisabledDefaults([netcup, env, values]).map((x) => x.var).sort();
    assert.deepEqual(vars, ["AGENT_MIRROR", "ARTIFACT_STORAGE_BACKEND", "PASSKEY_CONFIRM", "PHONE_HANDOFF"]);
  });
  it("does not flag enabled defaults, comments, non-production files or unread variables", () => {
    assert.deepEqual(detectDisabledDefaults([{ path: "docker-compose.prod.yml", text: "A: ${LOG_LEVEL:-info}\nB: ${X:-true}\n# C: ${Y:-disabled}\n" }]), []);
    assert.deepEqual(detectDisabledDefaults([{ path: "docker-compose.dev.yml", text: "X: ${ARTIFACT_STORAGE_BACKEND:-disabled}" }, { path: ".env.example", text: "A=off" }]), []);
    assert.equal(isProdConfigPath("docker-compose.test.yml"), false);
    assert.equal(isProdConfigPath("docker-compose.prod.yml"), true);
    assert.deepEqual(dependenciesOf([{ path: "src/a.py", text: "MY_ARTIFACT_STORAGE_BACKEND_X = 1" }], detectDisabledDefaults([prod])), []);
    assert.deepEqual(dependenciesOf([prod], detectDisabledDefaults([prod])), [], "a config file reading itself is not a reader");
  });
  it("turns each dependency into one epic requirement and scans from a file listing", () => {
    const files = { [prod.path]: prod.text, [netcup.path]: netcup.text, [code.path]: code.text };
    const deps = scanProdDisabled({ tracked: Object.keys(files), changed: [code.path], read: (p) => files[p] });
    const reqs = disabledDepReqs(deps);
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].id, "PD-ARTIFACT_STORAGE_BACKEND");
    assert.match(reqs[0].quote, /docker-compose\.prod\.yml:4/);
    assert.match(reqs[0].quote, /post-deploy journey plus a readiness\/health entry/);
    assert.deepEqual(scanProdDisabled({ tracked: [prod.path], changed: ["src/none.py"], read: () => { throw new Error("x"); } }), []);
  });
});

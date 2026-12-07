import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { disabledDepReqs } from "./proddefault.mjs";

describe("production-disabled dependency journey (#6497 R2)", () => {
  it("each dependency yields a post-deploy journey requirement that asks for a readiness/health entry", () => {
    const reqs = disabledDepReqs([{ var: "PASSKEY_CONFIRM", value: "off", file: ".env.production", line: 2, readBy: "src/passkey.py" }]);
    assert.equal(reqs[0].id, "PD-PASSKEY_CONFIRM");
    assert.match(reqs[0].quote, /post-deploy journey plus a readiness\/health entry/);
    assert.deepEqual(disabledDepReqs([]), []);
  });
});

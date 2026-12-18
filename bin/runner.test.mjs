import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { withoutCoreDumps } from "./runner.mjs";

test("builder spawn disables core dumps on posix (#6924)", { skip: process.platform === "win32" }, () => {
  const sp = withoutCoreDumps("echo", ["a b", "$HOME"], "linux");
  assert.equal(sp.bin, "sh");
  assert.match(sp.args[1], /ulimit -c 0/);
  assert.deepEqual(sp.args.slice(2), ["echo", "a b", "$HOME"]);
  assert.equal(execFileSync(sp.bin, sp.args, { encoding: "utf8" }), "a b $HOME\n"); // args pass through unmangled
  const lim = withoutCoreDumps("sh", ["-c", "ulimit -c"], "linux");
  assert.equal(execFileSync(lim.bin, lim.args, { encoding: "utf8" }).trim(), "0");
});

test("win32 has no rlimit wrapper", () => {
  assert.deepEqual(withoutCoreDumps("claude", ["-p"], "win32"), { bin: "claude", args: ["-p"] });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { runSensor, snapshot, type SensorContext } from "../src/sensors/runner.js";
import { tempRepo } from "./helpers.js";

function ctx(repo: string, over: Partial<SensorContext> = {}): SensorContext {
  const baseRef = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  return { cwd: repo, issueKey: "T-1", baseRef, allowedScope: ["src/**", "test/**"], packSensors: [], stageScope: ["src/**"], stageSnapshot: new Map(), ...over };
}

test("drift flags files outside the plan, skip markers and deleted tests", async () => {
  const repo = tempRepo();
  mkdirSync(join(repo, "test"));
  writeFileSync(join(repo, "test/a.test.js"), "test('x', () => {})\n");
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "tests"], { cwd: repo });
  const c = ctx(repo);
  assert.equal((await runSensor("drift", { type: "builtin", name: "drift" }, c)).ok, true);
  writeFileSync(join(repo, "package.json"), '{"name":"x"}\n');
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/b.test.js"), "it.skip('later', () => {})\n");
  rmSync(join(repo, "test/a.test.js"));
  const r = await runSensor("drift", { type: "builtin", name: "drift" }, c);
  assert.equal(r.ok, false);
  assert.match(r.details, /package\.json changed but is outside/);
  assert.match(r.details, /skip\/only marker/);
  assert.match(r.details, /test\/a\.test\.js is a test file and was deleted/);
});

test("progress requires a change inside the stage scope since the stage started", async () => {
  const repo = tempRepo();
  const c = ctx(repo);
  c.stageSnapshot = snapshot(repo, c.baseRef);
  assert.equal((await runSensor("progress", { type: "builtin", name: "progress" }, c)).ok, false);
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/x.js"), "export {}\n");
  assert.equal((await runSensor("progress", { type: "builtin", name: "progress" }, c)).ok, true);
});

test("secrets sensor scans added content and never echoes the value", async () => {
  const repo = tempRepo();
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/conf.js"), 'const token = "ghp_' + "a".repeat(36) + '";\n');
  const r = await runSensor("secrets", { type: "builtin", name: "secrets" }, ctx(repo));
  assert.equal(r.ok, false);
  assert.ok(!r.details.includes("aaaaaaaa"));
});

test("command sensor: expect fail for the red phase", async () => {
  const repo = tempRepo();
  assert.equal((await runSensor("red", { type: "command", command: "exit 1", expect: "fail", optional: false, timeoutSec: 10 }, ctx(repo))).ok, true);
  const g = await runSensor("green", { type: "command", command: "echo boom; exit 1", expect: "pass", optional: false, timeoutSec: 10 }, ctx(repo));
  assert.equal(g.ok, false);
  assert.match(g.details, /boom/);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config/load.js";
import { DryRunRunner } from "../src/agents/dryRun.js";
import { FileGate } from "../src/gates/gates.js";
import { ModeMismatchError, modeMismatch, recordedMode } from "../src/orchestrator/mode.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { loadState, runDir, saveState } from "../src/orchestrator/state.js";
import { DryRunPlanRunner } from "../src/planning/dryRun.js";
import { Planner } from "../src/planning/planner.js";
import { loadPlan, planDir, savePlan } from "../src/planning/state.js";
import { listRecordings } from "../src/ui/recordings.js";
import { HARNESS_ROOT, tempRepo } from "./helpers.js";

const lc = await loadConfig(`${HARNESS_ROOT}agenticrig.config.yaml`);
const planner = (repo: string, dryRun: boolean, startOver = false) => {
  const log: string[] = [];
  return { p: new Planner(lc, { runner: new DryRunPlanRunner(), gate: new FileGate(planDir(repo, "PLAN-1")), repo, dryRun, startOver, log: (m) => log.push(m) }), log };
};
const auditLines = (path: string) => readFileSync(path, "utf8").trim().split("\n").length;

test("MO1: a plan records its mode; a live run refuses to resume dry-run output and says how to start over", async () => {
  const repo = tempRepo();
  const s = await planner(repo, true).p.plan("PLAN-1");
  assert.equal(s.mode, "dry-run");
  assert.equal(s.status, "waiting-gate");
  const audit = join(planDir(repo, "PLAN-1"), "audit.jsonl");
  const before = auditLines(audit);
  FileGate.decide(planDir(repo, "PLAN-1"), "requirements", { status: "approved", by: "product.owner@example.com" });
  await assert.rejects(planner(repo, false).p.plan("PLAN-1"), (e: unknown) => {
    assert.ok(e instanceof ModeMismatchError);
    assert.match(e.message, /started as a dry run/);
    assert.match(e.message, /placeholder content/);
    assert.match(e.message, /agenticrig plan PLAN-1 --start-over/);
    return true;
  });
  assert.equal(auditLines(audit), before, "nothing was written to the plan's evidence");
  assert.equal(loadPlan(repo, "PLAN-1")!.stages.epic, undefined, "no live stage ran on the placeholder requirements");
});

test("MO2: the other way round, a dry run refuses to continue a live plan", () => {
  const e = modeMismatch("plan", "PLAN-1", "live", "dry-run", " --repo ../app");
  assert.ok(e);
  assert.match(e.message, /started live/);
  assert.match(e.message, /agenticrig plan PLAN-1 --repo \.\.\/app --dry-run --start-over/);
  assert.equal(modeMismatch("run", "R-1", "live", "live"), undefined);
  assert.equal(modeMismatch("run", "R-1", undefined, "live"), undefined, "unknown old mode: no refusal");
});

test("MO3: plans and runs from before modes were recorded get theirs from the first start record", async () => {
  const repo = tempRepo();
  const s = await planner(repo, true).p.plan("PLAN-1");
  delete s.mode;
  savePlan(repo, s);
  assert.equal(recordedMode(loadPlan(repo, "PLAN-1"), join(planDir(repo, "PLAN-1"), "audit.jsonl")), "dry-run");
  await assert.rejects(planner(repo, false).p.plan("PLAN-1"), ModeMismatchError);
});

test("MO4: --start-over keeps the old plan, renamed, and starts a new one in the requested mode", async () => {
  const repo = tempRepo();
  const old = await planner(repo, true).p.plan("PLAN-1");
  old.confluence = { epic: { id: "9306113", title: "PLAN-1 epic", url: "https://example.atlassian.net/wiki/x", version: 2 } as never };
  savePlan(repo, old);
  const { p, log } = planner(repo, true, true);
  const s = await p.plan("PLAN-1");
  assert.match(readFileSync(join(planDir(repo, "PLAN-1"), "audit.jsonl"), "utf8").split("\n")[0], /"seq":1,/, "a new audit chain");
  assert.equal(s.mode, "dry-run");
  assert.equal(s.confluence?.epic && (s.confluence.epic as { id: string }).id, "9306113", "keeps updating the same Confluence page");
  const kept = readdirSync(join(repo, ".agenticrig", "plans")).filter((d) => d.startsWith("PLAN-1.dry-run-"));
  assert.equal(kept.length, 1, "old plan kept as evidence");
  assert.ok(existsSync(join(repo, ".agenticrig", "plans", kept[0], "audit.jsonl")));
  assert.ok(log.some((l) => /Started over: the previous plan \(dry-run\) is kept at/.test(l)));
  assert.match(readFileSync(join(planDir(repo, "PLAN-1"), "audit.jsonl"), "utf8"), /"type":"plan.start"[^\n]*"startedOver":true/);
  assert.deepEqual(listRecordings(repo).map((r) => r.id), ["PLAN-1:plan"], "archived copies are not offered as recordings");
});

test("MO5: --start-over refuses a plan that is already published to Jira", async () => {
  const repo = tempRepo();
  const s = await planner(repo, true).p.plan("PLAN-1");
  s.published.stories = { S1: "PLAN-2" };
  savePlan(repo, s);
  await assert.rejects(planner(repo, true, true).p.plan("PLAN-1"), /already published to Jira \(PLAN-2\)/);
});

test("MO6: dry-run gates say they approve placeholder content, in the request and the reason", async () => {
  const repo = tempRepo();
  const s = await planner(repo, true).p.plan("PLAN-1");
  const req = JSON.parse(readFileSync(join(planDir(repo, "PLAN-1"), "gates", "requirements.json"), "utf8")).request;
  assert.equal(req.dryRun, true);
  assert.match(req.summary, /^DRY RUN: you are approving placeholder content from the offline agent/);
  assert.match(s.reason!, /^Dry run \(placeholder content\): Waiting for gate "requirements"/);
});

test("MO7: delivery runs record their mode and refuse a resume in the other mode; start over works", async () => {
  const repo = tempRepo();
  const orch = (dryRun: boolean, startOver = false) => new Orchestrator(lc, { runner: new DryRunRunner("RUN-1"), gate: new FileGate(runDir(repo, "RUN-1")), repo, dryRun, startOver, log: () => {} });
  const s = await orch(true).run("RUN-1");
  assert.equal(s.mode, "dry-run");
  const gate = JSON.parse(readFileSync(join(runDir(repo, "RUN-1"), "gates", "spec.json"), "utf8")).request;
  assert.equal(gate.dryRun, true);
  assert.match(gate.summary, /^DRY RUN: you are approving placeholder content/);
  await assert.rejects(orch(false).run("RUN-1"), (e: unknown) => e instanceof ModeMismatchError && /agenticrig run RUN-1 --start-over/.test(e.message));
  const again = await orch(true, true).run("RUN-1");
  assert.equal(again.mode, "dry-run");
  const fresh = readFileSync(join(runDir(repo, "RUN-1"), "audit.jsonl"), "utf8");
  assert.match(fresh.split("\n")[0], /"seq":1,/, "a new audit chain");
  assert.match(fresh, /"type":"run.start"[^\n]*"startedOver":true/);
  assert.ok(readdirSync(join(repo, ".agenticrig", "runs")).some((d) => d.startsWith("RUN-1.dry-run-")));
  // A live run with commits is sent back with rework, not started over.
  const live = loadState(repo, "RUN-1")!;
  live.mode = "live"; live.commit = "abc123def4567890";
  saveState(repo, live);
  await assert.rejects(orch(false, true).run("RUN-1"), /Use agenticrig rework RUN-1/);
  writeFileSync(join(repo, "unused.txt"), "");
});

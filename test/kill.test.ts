import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config/load.js";
import type { AgentRunner, StageRequest, StageResponse } from "../src/agents/runner.js";
import { DryRunRunner } from "../src/agents/dryRun.js";
import { FileGate } from "../src/gates/gates.js";
import { JiraClient } from "../src/integrations/jira/client.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { killed, killInfo, runDir, watchKill } from "../src/orchestrator/state.js";
import { DryRunPlanRunner } from "../src/planning/dryRun.js";
import { Planner } from "../src/planning/planner.js";
import { PublishHalted, publishPlan } from "../src/planning/publish.js";
import { loadPlan, planDir } from "../src/planning/state.js";
import { HARNESS_ROOT, tempRepo } from "./helpers.js";

const lc = await loadConfig(`${HARNESS_ROOT}agenticrig.config.yaml`);
const kill = (repo: string, key: string) => { mkdirSync(runDir(repo, key), { recursive: true }); writeFileSync(join(runDir(repo, key), "KILL"), "killed by ops@example.com at 2026-12-31T18:16:40Z\n"); };
const cli = (args: string[]) => spawnSync(process.execPath, ["--import", "tsx", join(HARNESS_ROOT, "src", "cli.ts"), ...args], { cwd: HARNESS_ROOT, encoding: "utf8" });

/** An agent that works until it is aborted (or 10 s pass). */
class SlowRunner implements AgentRunner {
  started = 0;
  async run(req: StageRequest): Promise<StageResponse> {
    this.started++;
    await new Promise<void>((res) => {
      const t = setTimeout(res, 10_000);
      req.abort.signal.addEventListener("abort", () => { clearTimeout(t); res(); });
    });
    return { ok: false, sessionId: "slow", costUsd: 0.01, turns: 1, text: "", error: req.abort.signal.aborted ? "AbortError" : undefined, denials: [] };
  }
}

test("KS1: Jira calls that succeed with no body (201 issue link, 204 update) no longer fail", async () => {
  const replies: Record<string, Response> = {};
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (url.endsWith("/rest/api/3/issueLink")) return new Response(null, { status: 201 });
    if (init?.method === "PUT") return new Response(null, { status: 204 });
    return replies[url] ?? new Response(JSON.stringify({ key: "MYHLTH-11" }), { status: 201, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const jira = new JiraClient({ baseUrl: "https://example.atlassian.net", email: "e", apiToken: "t", fetchImpl });
  await jira.linkIssues("Blocks", "MYHLTH-11", "MYHLTH-12");
  await jira.updateIssue("MYHLTH-10", { summary: "x" });
  assert.deepEqual(await jira.createIssue({ summary: "s" }), { key: "MYHLTH-11" });
});

test("KS2: the watcher aborts a running agent as soon as the kill switch is set", async () => {
  const repo = tempRepo();
  const c = new AbortController();
  const stop = watchKill(repo, "PLAN-1", c, 50);
  kill(repo, "PLAN-1");
  await new Promise((r) => setTimeout(r, 200));
  stop();
  assert.equal(c.signal.aborted, true);
  assert.match(killInfo(repo, "PLAN-1")!, /killed by ops@example\.com/);
});

test("KS3: a kill during an agent attempt aborts it within seconds; no documents, gate or later stage", async () => {
  const repo = tempRepo();
  const runner = new SlowRunner();
  const planner = new Planner(lc, { runner, gate: new FileGate(planDir(repo, "PLAN-2")), repo, dryRun: true, log: () => {} });
  setTimeout(() => kill(repo, "PLAN-2"), 300);
  const t0 = Date.now();
  const s = await planner.plan("PLAN-2");
  assert.ok(Date.now() - t0 < 4000, `stopped in ${Date.now() - t0} ms`);
  assert.equal(s.status, "killed");
  assert.match(s.reason!, /Kill switch is set \(killed by ops@example\.com.*agenticrig unkill PLAN-2 --by <name>/);
  assert.equal(runner.started, 1, "no further attempt");
  assert.notEqual(s.stages.requirements?.status, "passed");
  assert.ok(!existsSync(join(planDir(repo, "PLAN-2"), "gates", "requirements.json")), "no gate was asked");
  assert.match(readFileSync(join(planDir(repo, "PLAN-2"), "audit.jsonl"), "utf8"), /"type":"plan.killed"[^\n]*"during":true/);
});

test("KS4: a kill set while a gate waits: the decision is not applied and nothing is published until it is cleared", async () => {
  const repo = tempRepo();
  const dir = planDir(repo, "PLAN-3");
  const planner = () => new Planner(lc, { runner: new DryRunPlanRunner(), gate: new FileGate(dir), repo, dryRun: true, log: () => {} });
  await planner().plan("PLAN-3");
  kill(repo, "PLAN-3");
  FileGate.decide(dir, "requirements", { status: "approved", by: "product.owner@example.com" }); // e.g. written by hand
  const s = await planner().plan("PLAN-3");
  assert.equal(s.status, "killed");
  assert.notEqual(s.gates.requirements?.status, "approved", "the decision was not acted on");
  assert.equal(s.stages.epic, undefined, "no later stage ran");
  // Cleared: the plan continues from where it was.
  const r = cli(["unkill", "PLAN-3", "--by", "ops@example.com", "--reason", "false alarm", "--repo", repo]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(killed(repo, "PLAN-3"), false);
  const after = await planner().plan("PLAN-3");
  assert.equal(after.gates.requirements?.status, "approved");
  assert.equal(after.stages.epic?.status, "passed");
  assert.match(readFileSync(join(dir, "audit.jsonl"), "utf8"), /"type":"kill.cleared","by":"ops@example\.com","reason":"false alarm"/);
});

test("KS5: a resumed plan with every stage passed still checks the kill switch before publishing", async () => {
  const repo = tempRepo();
  const dir = planDir(repo, "PLAN-4");
  const planner = () => new Planner(lc, { runner: new DryRunPlanRunner(), gate: new FileGate(dir), repo, dryRun: true, log: () => {} });
  for (const g of ["requirements", "epic", "backlog"] as const) {
    await planner().plan("PLAN-4");
    FileGate.decide(dir, g, { status: "approved", by: "product.owner@example.com" });
  }
  kill(repo, "PLAN-4");
  const s = await planner().plan("PLAN-4");
  assert.equal(s.status, "killed");
  assert.ok(!existsSync(join(dir, "publish-preview.json")), "nothing published, not even the preview");
  assert.equal(loadPlan(repo, "PLAN-4")!.gates.backlog?.status !== "approved", true);
});

test("KS6: publishing stops between two Jira writes when the kill switch is set, with progress saved", async () => {
  let calls = 0, stopAfter = 2, saved = 0;
  const jira = {
    getDescriptionAdf: async () => ({ type: "doc", version: 1, content: [] }),
    updateIssue: async () => { calls++; },
    createIssue: async () => ({ key: `X-${++calls}` }),
    linkIssues: async () => { calls++; },
    addComment: async () => { calls++; },
  } as unknown as JiraClient;
  const repo = tempRepo();
  const dir = planDir(repo, "PLAN-5");
  const planner = () => new Planner(lc, { runner: new DryRunPlanRunner(), gate: new FileGate(dir), repo, dryRun: true, log: () => {} });
  for (const g of ["requirements", "epic", "backlog"] as const) { await planner().plan("PLAN-5"); FileGate.decide(dir, g, { status: "approved", by: "product.owner@example.com" }); }
  const s = loadPlan(repo, "PLAN-5")!;
  await assert.rejects(publishPlan(jira, s, lc.config.planning, "PLAN", () => { saved++; }, () => {}, () => calls >= stopAfter), PublishHalted);
  assert.equal(calls, stopAfter, "no write after the kill");
  assert.ok(saved >= 1, "progress up to the kill is saved");
});

test("KS7: delivery runs: a kill while a gate waits stops the run and the decision is not applied", async () => {
  const repo = tempRepo();
  const orch = () => new Orchestrator(lc, { runner: new DryRunRunner("RUN-1"), gate: new FileGate(runDir(repo, "RUN-1")), repo, dryRun: true, log: () => {} });
  await orch().run("RUN-1");
  kill(repo, "RUN-1");
  FileGate.decide(runDir(repo, "RUN-1"), "spec", { status: "approved", by: "reviewer@example.com" });
  const s = await orch().run("RUN-1");
  assert.equal(s.status, "killed");
  assert.notEqual(s.gates.spec?.status, "approved");
});

test("KS8: the CLI refuses gate decisions while killed, records kill and unkill, and unkill needs a name", () => {
  const repo = tempRepo();
  assert.equal(cli(["kill", "RUN-2", "--by", "ops@example.com", "--repo", repo]).status, 0);
  const a = cli(["approve", "RUN-2", "spec", "--by", "reviewer@example.com", "--repo", repo]);
  assert.equal(a.status, 3);
  assert.match(a.stderr, /Not recorded: the kill switch is set for RUN-2 \(killed by ops@example\.com/);
  assert.equal(cli(["unkill", "RUN-2", "--repo", repo]).status, 2, "--by is required");
  assert.equal(cli(["unkill", "RUN-2", "--by", "ops@example.com", "--repo", repo]).status, 0);
  assert.equal(killed(repo, "RUN-2"), false);
});

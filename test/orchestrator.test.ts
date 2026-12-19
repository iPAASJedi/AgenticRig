import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config/load.js";
import { DryRunRunner } from "../src/agents/dryRun.js";
import { AutoApproveGate, FileGate, type GateService } from "../src/gates/gates.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runDir } from "../src/orchestrator/state.js";
import { AuditLog } from "../src/evidence/audit.js";
import { HARNESS_ROOT, tempRepo } from "./helpers.js";

const lc = await loadConfig(`${HARNESS_ROOT}agenticrig.config.yaml`);
const orch = (repo: string, gate: GateService, key = "DEMO-1") =>
  new Orchestrator(lc, { runner: new DryRunRunner(key), gate, repo, dryRun: true, log: () => {} });

test("dry run goes end to end; the guard blocks drift and the retry loop recovers", async () => {
  const repo = tempRepo();
  const s = await orch(repo, new AutoApproveGate()).run("DEMO-1");
  assert.equal(s.status, "done", s.reason);
  assert.equal(s.tier, "medium");
  assert.equal(s.stages.build?.attempts, 2);
  assert.match(s.stages.build?.denials?.[0].reason ?? "", /outside this stage's write scope/);
  assert.equal(readFileSync(join(repo, "package.json"), "utf8"), '{"name":"target"}\n', "drift attempt never reached disk");
  assert.equal(s.gates.spec?.status, "approved");
  assert.equal(s.gates.design, undefined, "design gate only applies to high risk");
  assert.equal(s.stages.release?.status, "passed");
  const csv = readFileSync(join(runDir(repo, "DEMO-1"), "traceability.csv"), "utf8");
  assert.match(csv, /DEMO-1,AC1,.*,yes/);
  assert.equal(AuditLog.verify(join(runDir(repo, "DEMO-1"), "audit.jsonl")).ok, true);
});

test("an asynchronous gate pauses the run until a person approves", async () => {
  const repo = tempRepo();
  const dir = runDir(repo, "DEMO-2");
  let s = await orch(repo, new FileGate(dir), "DEMO-2").run("DEMO-2");
  assert.equal(s.status, "waiting-gate");
  assert.equal(s.stages.intake?.status, "passed");
  assert.equal(s.stages.discovery, undefined);
  FileGate.decide(dir, "spec", { status: "approved", by: "reviewer@example.com" });
  s = await orch(repo, new FileGate(dir), "DEMO-2").run("DEMO-2");
  assert.equal(s.status, "done", s.reason);
  assert.equal(s.gates.spec?.by, "reviewer@example.com");
});

test("a rejected gate sends the stage back with the reviewer's comment", async () => {
  const repo = tempRepo();
  const dir = runDir(repo, "DEMO-3");
  await orch(repo, new FileGate(dir), "DEMO-3").run("DEMO-3");
  FileGate.decide(dir, "spec", { status: "rejected", by: "po@example.com", comment: "Add a criterion for duplicates" });
  let s = await orch(repo, new FileGate(dir), "DEMO-3").run("DEMO-3");
  assert.equal(s.status, "changes-requested");
  assert.equal(s.stages.intake?.feedback, "Add a criterion for duplicates");
  s = await orch(repo, new FileGate(dir), "DEMO-3").run("DEMO-3");
  assert.equal(s.status, "waiting-gate", "reworked spec asks for approval again");
});

test("editing the spec makes downstream stages stale and re-runs them", async () => {
  const repo = tempRepo();
  let s = await orch(repo, new AutoApproveGate(), "DEMO-4").run("DEMO-4");
  assert.equal(s.status, "done");
  appendFileSync(join(repo, "specs/DEMO-4.md"), "- AC3: Duplicate requests are rejected.\n");
  s = await orch(repo, new AutoApproveGate(), "DEMO-4").run("DEMO-4");
  assert.equal(s.status, "done", s.reason);
  const audit = readFileSync(join(runDir(repo, "DEMO-4"), "audit.jsonl"), "utf8");
  assert.match(audit, /run\.spec-changed/);
});

test("the kill switch stops a run before the next step", async () => {
  const repo = tempRepo();
  const s0 = await orch(repo, new FileGate(runDir(repo, "DEMO-5")), "DEMO-5").run("DEMO-5");
  assert.equal(s0.status, "waiting-gate");
  writeFileSync(join(repo, ".agenticrig", "KILL"), "stop\n");
  FileGate.decide(runDir(repo, "DEMO-5"), "spec", { status: "approved", by: "x" });
  const s = await orch(repo, new FileGate(runDir(repo, "DEMO-5")), "DEMO-5").run("DEMO-5");
  assert.equal(s.status, "killed");
  assert.ok(existsSync(join(repo, ".agenticrig", ".gitignore")));
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config/load.js";
import { DryRunRunner } from "../src/agents/dryRun.js";
import type { AgentRunner, StageRequest, StageResponse } from "../src/agents/runner.js";
import { mergeAnswers, openQuestions, parseAnswerArgs, questionId, recordAnswers } from "../src/gates/answers.js";
import { FileGate } from "../src/gates/gates.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { loadState, runDir } from "../src/orchestrator/state.js";
import { DryRunPlanRunner } from "../src/planning/dryRun.js";
import { Planner } from "../src/planning/planner.js";
import { loadPlan, planDir } from "../src/planning/state.js";
import { HARNESS_ROOT, tempRepo } from "./helpers.js";

const lc = await loadConfig(`${HARNESS_ROOT}agenticrig.config.yaml`);
const URGENT = "Which notification types count as urgent?"; // the plan dry run's open question

/** Records every prompt; otherwise the given runner. */
class Recording implements AgentRunner {
  prompts: { stage: string; prompt: string }[] = [];
  constructor(private readonly inner: AgentRunner, private readonly edit?: (req: StageRequest, r: StageResponse) => void) {}
  async run(req: StageRequest): Promise<StageResponse> {
    this.prompts.push({ stage: req.stage.id, prompt: req.prompt });
    const r = await this.inner.run(req);
    this.edit?.(req, r);
    return r;
  }
}

test("AN1: questions get stable ids; answers parse, match, merge and refuse unknown ids", () => {
  assert.equal(questionId("Which types are urgent?"), questionId("  which   types are URGENT? "));
  assert.match(questionId("x"), /^Q[0-9a-f]{6}$/);
  const qs = openQuestions([{ text: "A?", source: "intake" }, { text: "B?", source: "design" }, { text: "A?", source: "intake" }]);
  assert.deepEqual(qs.map((q) => q.text), ["A?", "B?"], "duplicates collapse");
  const a = recordAnswers(qs, [{ id: qs[0].id, answer: "Yes" }, { id: "Q000000", answer: "unknown" }], "spec", "po@example.com", "2026-12-31T10:00:00Z");
  assert.equal(a.length, 1, "unknown ids are ignored, not guessed");
  assert.deepEqual(openQuestions(qs, a).map((q) => q.text), ["B?"], "answered questions are no longer open");
  assert.equal(mergeAnswers(a, [{ ...a[0], answer: "No" }])[0].answer, "No", "a later answer replaces an earlier one");
  assert.deepEqual(parseAnswerArgs([`${qs[0].id}=Read-only; a=b`]), [{ id: qs[0].id, answer: "Read-only; a=b" }]);
  assert.throws(() => parseAnswerArgs(["nope"]), /--answer takes <question-id>=<answer>/);
});

test("AN2: plan lane: answers given at a gate become decisions in later prompts, the documents and the Jira epic", async () => {
  const repo = tempRepo();
  const dir = planDir(repo, "PLAN-9");
  const runner = new Recording(new DryRunPlanRunner());
  const planner = () => new Planner(lc, { runner, gate: new FileGate(dir), repo, dryRun: true, log: () => {} });
  await planner().plan("PLAN-9");
  const req = FileGate.pendingRequest(dir, "requirements")!;
  assert.deepEqual(req.questions!.map((q) => q.text), [URGENT], "the gate asks the open question");
  FileGate.decide(dir, "requirements", { status: "approved", by: "product.owner@example.com", answers: [{ id: req.questions![0].id, answer: "Clinical alerts and security notices only." }] });
  await planner().plan("PLAN-9");
  const s = loadPlan(repo, "PLAN-9")!;
  assert.equal(s.answers?.length, 1);
  assert.equal(s.answers![0].by, "product.owner@example.com");
  const epicPrompt = runner.prompts.find((p) => p.stage === "epic")!.prompt;
  assert.match(epicPrompt, /## Decisions recorded at gates/);
  assert.match(epicPrompt, /Clinical alerts and security notices only\./);
  const reqDoc = readFileSync(join(repo, "docs/agenticrig/PLAN-9/requirements.md"), "utf8");
  assert.match(reqDoc, /## Open questions\n\nNone\./, "answered questions leave the open list");
  assert.match(reqDoc, /## Decisions at gates[\s\S]*Clinical alerts and security notices only\. \| product\.owner@example\.com/);
  assert.match(readFileSync(join(repo, "docs/agenticrig/PLAN-9/epic.md"), "utf8"), /## Decisions[\s\S]*Clinical alerts/);
  assert.equal(FileGate.pendingRequest(dir, "epic")?.questions, undefined, "the next gate does not ask an answered question again");
  const audit = readFileSync(join(dir, "audit.jsonl"), "utf8");
  assert.match(audit, /"type":"gate.answers"/);
  assert.ok(!audit.includes("Clinical alerts"), "the audit log keeps ids and sizes, not the answer text");
});

test("AN3: sending a plan back with answers makes the stage rework from them", async () => {
  const repo = tempRepo();
  const dir = planDir(repo, "PLAN-8");
  const runner = new Recording(new DryRunPlanRunner());
  const planner = () => new Planner(lc, { runner, gate: new FileGate(dir), repo, dryRun: true, log: () => {} });
  await planner().plan("PLAN-8");
  const q = FileGate.pendingRequest(dir, "requirements")!.questions![0];
  FileGate.decide(dir, "requirements", { status: "rejected", by: "product.owner@example.com", comment: "Tighten urgency.", answers: [{ id: q.id, answer: "Only clinical alerts." }] });
  const after = await planner().plan("PLAN-8"); // applies the decision
  assert.equal(after.status, "changes-requested");
  assert.equal(after.answers?.[0].answer, "Only clinical alerts.", "answers given with a rejection still stand as decisions");
  await planner().plan("PLAN-8"); // reworks the stage
  const rework = runner.prompts.find((p) => p.stage === "requirements" && /Reviewer feedback/.test(p.prompt))!.prompt;
  assert.match(rework, /## Reviewer feedback from the last gate\nTighten urgency\.\n\nAnswers to the open questions \(update your output so it agrees with them\):/);
  assert.match(rework, /Answer \(product\.owner@example\.com\): Only clinical alerts\./);
});

test("AN4: answers that look like a secret are refused, nothing is recorded, and the gate asks again", async () => {
  const repo = tempRepo();
  const dir = planDir(repo, "PLAN-7");
  const planner = () => new Planner(lc, { runner: new DryRunPlanRunner(), gate: new FileGate(dir), repo, dryRun: true, log: () => {} });
  await planner().plan("PLAN-7");
  const q = FileGate.pendingRequest(dir, "requirements")!.questions![0];
  FileGate.decide(dir, "requirements", { status: "approved", by: "product.owner@example.com", answers: [{ id: q.id, answer: `use token ghp_${"a".repeat(36)}` }] });
  const s = await planner().plan("PLAN-7");
  assert.equal(s.status, "waiting-gate");
  assert.match(s.reason!, /may contain sensitive data/);
  assert.equal(s.answers, undefined);
  assert.equal(s.gates.requirements?.status, "pending");
  assert.match(readFileSync(join(dir, "audit.jsonl"), "utf8"), /"type":"gate.answers-refused"/);
});

test("AN5: delivery lane: spec-gate answers reach every later stage and the Jira comment; questions are not asked twice", async () => {
  const repo = tempRepo();
  const Q = "Should a merge need two reviewers?";
  const runner = new Recording(new DryRunRunner("RUN-9"), (req, r) => {
    if (req.stage.id === "intake" && r.structured) (r.structured as { questions: string[] }).questions = [Q];
  });
  const comments: string[] = [];
  const orch = () => {
    const o = new Orchestrator(lc, { runner, gate: new FileGate(runDir(repo, "RUN-9")), repo, dryRun: true, log: () => {} });
    (o as unknown as { comment: (k: string, t: string) => Promise<void> }).comment = async (_k, t) => { comments.push(t); };
    return o;
  };
  await orch().run("RUN-9");
  const req = FileGate.pendingRequest(runDir(repo, "RUN-9"), "spec")!;
  assert.deepEqual(req.questions!.map((q) => [q.text, q.source]), [[Q, "intake"]]);
  FileGate.decide(runDir(repo, "RUN-9"), "spec", { status: "approved", by: "reviewer@example.com", answers: [{ id: req.questions![0].id, answer: "Yes, two reviewers for high risk." }] });
  await orch().run("RUN-9");
  const s = loadState(repo, "RUN-9")!;
  assert.equal(s.answers?.[0].answer, "Yes, two reviewers for high risk.");
  // First-attempt task prompts (retries resume the same session and send only the failures).
  const later = runner.prompts.filter((p) => p.stage !== "intake" && p.prompt.startsWith("# Work item"));
  assert.ok(later.length >= 1, "later stages ran");
  assert.ok(later.every((p) => /## Decisions recorded at gates[\s\S]*Yes, two reviewers for high risk\./.test(p.prompt)), "every later stage sees the decision");
  assert.ok(comments.some((c) => /approved by reviewer@example\.com\.\nAnswers to open questions:\n- Should a merge need two reviewers\? Answer: Yes, two reviewers/.test(c)));
  const design = FileGate.pendingRequest(runDir(repo, "RUN-9"), "design");
  if (design) assert.equal(design.questions, undefined, "an answered question is not asked again at the next gate");
});

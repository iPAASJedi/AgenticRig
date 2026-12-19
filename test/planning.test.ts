import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlanningConfig } from "../src/config/schema.js";
import { loadConfig } from "../src/config/load.js";
import { FileGate } from "../src/gates/gates.js";
import { markdownToAdf } from "../src/integrations/jira/adf.js";
import { JiraClient } from "../src/integrations/jira/client.js";
import type { AgentRunner, StageRequest, StageResponse } from "../src/agents/runner.js";
import { DryRunPlanRunner } from "../src/planning/dryRun.js";
import { Planner } from "../src/planning/planner.js";
import { publishPlan } from "../src/planning/publish.js";
import { checkEpic, checkRequirements, checkStories, dependencyCycle } from "../src/planning/quality.js";
import { loadPlan, planDir, type PlanState } from "../src/planning/state.js";
import type { Requirement, Story } from "../src/planning/types.js";
import { HARNESS_ROOT, tempRepo } from "./helpers.js";

const cfg = PlanningConfig.parse({});
const fr = (id: string, statement: string, priority: Requirement["priority"] = "must"): Requirement => ({ id, type: "functional", category: "core", statement, rationale: "r", acceptance: "Scripted scenario passes.", priority, source: "epic" });
const nfr = (id: string, category: string, acceptance: string): Requirement => ({ id, type: "non-functional", category, statement: `The service shall meet the ${category} target.`, rationale: "r", acceptance, priority: "must", source: "epic" });
const goodNfrs = [nfr("NFR-1", "security", "OWASP ASVS level 2"), nfr("NFR-2", "performance", "p95 under 300 ms"), nfr("NFR-3", "availability", "99.9% monthly"), nfr("NFR-4", "observability", "100% of changes logged within 60 s")];
const reqsOut = (requirements: Requirement[]) => ({ requirements, assumptions: [], outOfScope: [], questions: [], summary: "" });

test("requirements: testable, unambiguous, singular, measurable, required NFR categories", () => {
  assert.deepEqual(checkRequirements(reqsOut([fr("FR-1", "The service shall store each preference."), ...goodNfrs]), cfg), []);
  const p = checkRequirements(reqsOut([
    fr("FR-1", "The page loads fast and is user-friendly"),
    fr("FR-1", "The service shall send email and the service shall log it."),
    fr("F-3", "The service shall do X."),
    nfr("NFR-1", "performance", "Feels quick to people"),
  ]), cfg).join("\n");
  for (const m of [/FR-1: write the statement with "shall"/, /vague wording \(user-friendly, fast\)/, /FR-1: duplicate id/, /more than one "shall"/, /F-3: functional requirements need ids like FR-1/, /NFR-1: an NFR needs a measurable fit criterion/, /Missing non-functional categories this project requires: security, availability, observability/]) assert.match(p, m);
});

test("the HLS pack makes privacy and compliance NFRs mandatory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-hls-"));
  const base = readFileSync(`${HARNESS_ROOT}agenticrig.config.yaml`, "utf8");
  writeFileSync(join(dir, "agenticrig.config.yaml"), base.replace(/packs:\n(.|\n)*$/, "packs:\n  - packs/core\n  - packs/hls\n"));
  const lc = await loadConfig(join(dir, "agenticrig.config.yaml"));
  assert.deepEqual(lc.config.planning.requiredNfrCategories, ["security", "performance", "availability", "observability", "privacy", "compliance"]);
  assert.match(checkRequirements(reqsOut([fr("FR-1", "The service shall store each preference."), ...goodNfrs]), lc.config.planning).join(), /privacy, compliance/);
});

test("epic: measurable metrics, scope both ways, carries every must requirement", () => {
  const reqs = [fr("FR-1", "The service shall a."), fr("FR-2", "The service shall b.", "could")];
  const epic = { title: "Let members choose channels", problem: "p", outcome: "o", personas: ["member"], scopeIn: ["a"], scopeOut: ["b"], successMetrics: [{ metric: "opt-out rate", baseline: "18%", target: "under 10% in 90 days" }], requirementIds: ["FR-1"], risks: [], dependencies: [], summary: "" };
  assert.deepEqual(checkEpic(epic, reqs), []);
  const p = checkEpic({ ...epic, scopeOut: [], successMetrics: [{ metric: "happiness", baseline: "unknown", target: "much higher" }], requirementIds: ["FR-2", "FR-9"] }, reqs).join("\n");
  for (const m of [/Out-of-scope list is empty/, /target needs a number/, /Unknown requirement ids: FR-9/, /missing: FR-1/]) assert.match(p, m);
});

const story = (id: string, over: Partial<Story> = {}): Story => ({
  id, title: `Story ${id}`, asA: "care coordinator", iWant: `capability ${id}`, soThat: `benefit ${id}`,
  acceptanceCriteria: [{ id: "AC1", given: "a member with SMS", when: "a reminder is due", then: "one SMS is sent within 60 s" }],
  requirementIds: ["FR-1"], estimate: 3, priority: "must", dependsOn: [], labels: [], notes: "", ...over,
});

test("stories: INVEST checks and requirement coverage", () => {
  const reqs = [fr("FR-1", "The service shall a."), fr("FR-2", "The service shall b.", "should"), fr("FR-3", "The service shall c.", "could"), goodNfrs[0]];
  assert.deepEqual(checkStories({ stories: [story("S1"), story("S2", { requirementIds: ["FR-2", "NFR-1"], dependsOn: ["S1"] })], summary: "" }, reqs, cfg), [], "could requirements may stay uncovered");
  const p = checkStories({ stories: [
    story("S1", { asA: "user", estimate: 13 }),
    story("S2", { estimate: 4, dependsOn: ["S3", "S9"], acceptanceCriteria: [{ id: "AC1", given: "x", when: "y", then: "" }] }),
    story("S3", { dependsOn: ["S2"], soThat: "capability S3", acceptanceCriteria: Array.from({ length: 9 }, (_, i) => ({ id: `AC${i + 1}`, given: "g", when: "w", then: "it works as appropriate" })) }),
  ], summary: "" }, reqs, cfg).join("\n");
  for (const m of [/S1: "user" is too generic/, /S1: 13 points is above 8; split/, /S2: estimate 4 is not on the scale/, /S2 AC1: Given, When and Then must all be filled in/, /S2: depends on unknown stories S9/, /S3: "so that" repeats "I want"/, /S3: 9 acceptance criteria/, /vague wording \(appropriate, as appropriate\)/, /Dependency cycle: S2 -> S3 -> S2|Dependency cycle: S3 -> S2 -> S3/, /Requirements no story covers: FR-2, NFR-1/]) assert.match(p, m);
  assert.deepEqual(dependencyCycle([story("S1", { dependsOn: ["S2"] }), story("S2")]), []);
});

test("markdown to ADF: headings, lists, tables, code blocks and marks", () => {
  const doc = markdownToAdf("# Title\n\nSome **bold** and `code`.\n\n- a\n- b\n\n1. one\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```gherkin\nGiven x\n```");
  assert.deepEqual(doc.content.map((n) => n.type), ["heading", "paragraph", "bulletList", "orderedList", "table", "codeBlock"]);
  assert.deepEqual(doc.content[1].content!.map((n) => n.marks?.[0]?.type ?? "text"), ["text", "strong", "text", "code", "text"]);
  assert.equal(doc.content[4].content!.length, 2);
  assert.equal(doc.content[5].attrs?.language, "gherkin");
});

const BASE_PLAN_LC = await loadConfig(`${HARNESS_ROOT}agenticrig.config.yaml`);
function planner(repo: string, gate = new FileGate(planDir(repo, "PLAN-1")), runner: AgentRunner = new DryRunPlanRunner()) {
  const log: string[] = [];
  return { p: new Planner(BASE_PLAN_LC, { runner, gate, repo, dryRun: true, log: (m) => log.push(m) }), log };
}
const decide = (repo: string, gate: "requirements" | "epic" | "backlog", status: "approved" | "rejected", comment?: string) =>
  FileGate.decide(planDir(repo, "PLAN-1"), gate, { status, by: "product.owner@example.com", comment });

test("plan lane: read-only agents, checks with retries, gates, rework and a Jira preview", async () => {
  const repo = tempRepo();
  let { p, log } = planner(repo);
  let s = await p.plan("PLAN-1");
  assert.equal(s.status, "waiting-gate", "medium risk: requirements gate");
  assert.equal(s.stages.requirements?.attempts, 2, "the vague NFR was sent back once");
  assert.ok(log.some((l) => /vague wording/.test(l)));
  assert.ok(existsSync(join(repo, "docs/agenticrig/PLAN-1/requirements.md")));

  decide(repo, "requirements", "approved");
  ({ p, log } = planner(repo));
  s = await p.plan("PLAN-1");
  assert.equal(s.status, "waiting-gate");
  assert.match(s.reason!, /backlog/, "epic gate is high-risk only; backlog gate always applies");
  assert.equal(s.stages.stories?.attempts, 2, "the 13-point story was split after feedback");
  assert.match(readFileSync(join(repo, "docs/agenticrig/PLAN-1/stories.md"), "utf8"), /\| FR-4 \| Must \| S3 \|/);

  decide(repo, "backlog", "rejected", "Add a story for changing the default channels.");
  const prompts: string[] = [];
  const inner = new DryRunPlanRunner();
  inner.run({ stage: { id: "stories" }, prompt: "", audit: { write() {} } } as unknown as StageRequest); // past the deliberate first-attempt mistake
  const spy: AgentRunner = { run: (r: StageRequest): Promise<StageResponse> => { prompts.push(r.prompt); assert.deepEqual(r.stage.tools, ["Read", "Grep", "Glob"]); assert.deepEqual(r.policy.writeScope, []); return inner.run(r); } };
  ({ p } = planner(repo, undefined, spy));
  s = await p.plan("PLAN-1");
  assert.equal(s.status, "changes-requested");
  ({ p } = planner(repo, undefined, spy));
  s = await p.plan("PLAN-1");
  assert.match(prompts[0], /Reviewer feedback from the last gate\nAdd a story for changing the default channels/);
  assert.equal(s.status, "waiting-gate");
  decide(repo, "backlog", "approved");
  ({ p } = planner(repo));
  s = await p.plan("PLAN-1");
  assert.equal(s.status, "previewed");
  const preview = JSON.parse(readFileSync(join(planDir(repo, "PLAN-1"), "publish-preview.json"), "utf8")) as { action: string; target: string }[];
  assert.deepEqual(preview.map((w) => w.action), ["update-epic", "create-story", "create-story", "create-story", "link", "link", "summary-comment"]);
  assert.match(readFileSync(join(planDir(repo, "PLAN-1"), "requirements-trace.csv"), "utf8"), /^FR-4,functional,.*,S3,,yes$/m);
});

test("rejecting requirements makes the epic and stories stale and clears their approvals", async () => {
  const repo = tempRepo();
  const { p } = planner(repo, new FileGate(planDir(repo, "PLAN-1")));
  decide(repo, "requirements", "approved");
  decide(repo, "backlog", "approved");
  let s = await p.plan("PLAN-1");
  assert.equal(s.status, "previewed");
  s.gates = {};
  writeFileSync(join(planDir(repo, "PLAN-1"), "state.json"), JSON.stringify(s));
  decide(repo, "requirements", "rejected", "FR-2 should say quiet hours are per channel.");
  s = await planner(repo).p.plan("PLAN-1");
  assert.equal(s.status, "changes-requested");
  assert.equal(s.stages.requirements?.status, "pending");
  assert.equal(s.stages.epic?.status, "stale");
  assert.equal(s.stages.stories?.status, "stale");
  assert.equal(s.gates.backlog, undefined);
  assert.equal(JSON.parse(readFileSync(join(planDir(repo, "PLAN-1"), "gates/backlog.json"), "utf8")).status, "pending");
});

test("content scan: personal data in planning output is sent back", async () => {
  const repo = tempRepo();
  const inner = new DryRunPlanRunner();
  const leaky: AgentRunner = { run: async (r) => {
    const res = await inner.run(r);
    if (r.stage.id === "requirements") (res.structured as { assumptions: string[] }).assumptions.push("Test with member 123-45-6789");
    return res;
  } };
  const dir = mkdtempSync(join(tmpdir(), "plan-hls-"));
  writeFileSync(join(dir, "agenticrig.config.yaml"), readFileSync(`${HARNESS_ROOT}agenticrig.config.yaml`, "utf8").replace(/packs:\n(.|\n)*$/, "packs:\n  - packs/core\n  - packs/hls\n"));
  const hls = await loadConfig(join(dir, "agenticrig.config.yaml"));
  const s = await new Planner(hls, { runner: leaky, gate: new FileGate(planDir(repo, "PLAN-1")), repo, dryRun: true, log: () => {} }).plan("PLAN-1");
  assert.equal(s.status, "escalated");
  const scan = s.stages.requirements!.sensors!.find((r) => r.name === "content-scan")!;
  assert.equal(scan.ok, false);
  assert.match(scan.details, /hipaa-identifiers/);
  assert.doesNotMatch(scan.details, /123-45-6789/, "the value itself is never echoed");
});

test("publish: updates the epic keeping its original text, creates child stories and links, and resumes without duplicates", async () => {
  const repo = tempRepo();
  const { p } = planner(repo);
  decide(repo, "requirements", "approved");
  decide(repo, "backlog", "approved");
  const s = (await p.plan("PLAN-1")) as PlanState;
  const calls: { method: string; path: string; body?: any }[] = [];
  let n = 100, failOn = "S3";
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace("https://example.atlassian.net", "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? "GET", path, body });
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
    if (path.includes("fields=description")) return json({ fields: { description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Original epic text" }] }] } } });
    if (path === "/rest/api/3/issue" && body.fields.summary.includes("urgent") && failOn === "S3") return json({ errorMessages: ["boom"] }, 500);
    if (path === "/rest/api/3/issue") return json({ id: String(n), key: `PLAN-${n++}` }, 201);
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const jira = new JiraClient({ baseUrl: "https://example.atlassian.net", email: "a@example.com", apiToken: "t", fetchImpl });
  const cfg = (await loadConfig(`${HARNESS_ROOT}agenticrig.config.yaml`)).config.planning;
  await assert.rejects(publishPlan(jira, s, cfg, "PLAN", () => {}, () => {}), /500/);
  assert.deepEqual(s.published.stories, { S1: "PLAN-100", S2: "PLAN-101" });
  const epicPut = calls.find((c) => c.method === "PUT")!;
  assert.equal(epicPut.path, "/rest/api/3/issue/PLAN-1");
  const blocks = epicPut.body.fields.description.content;
  assert.equal(blocks[0].type, "heading");
  assert.deepEqual(blocks.slice(-2).map((b: any) => b.content[0].text), ["Original description", "Original epic text"]);
  assert.deepEqual(epicPut.body.update.labels, [{ add: "agenticrig" }]);
  const created = calls.filter((c) => c.path === "/rest/api/3/issue" && c.method === "POST");
  assert.deepEqual(created[0].body.fields.parent, { key: "PLAN-1" });
  assert.equal(created[0].body.fields.issuetype.name, "Story");

  failOn = "";
  calls.length = 0;
  await publishPlan(jira, s, cfg, "PLAN", () => {}, () => {});
  assert.deepEqual(s.published.stories, { S1: "PLAN-100", S2: "PLAN-101", S3: "PLAN-102" });
  assert.equal(calls.filter((c) => c.method === "PUT").length, 0, "the epic is not updated twice");
  assert.equal(calls.filter((c) => c.path === "/rest/api/3/issue" && c.method === "POST").length, 1, "only the missing story is created");
  const links = calls.filter((c) => c.path === "/rest/api/3/issueLink").map((c) => [c.body.outwardIssue.key, c.body.inwardIssue.key]);
  assert.deepEqual(links, [["PLAN-100", "PLAN-101"], ["PLAN-101", "PLAN-102"]], "dependency blocks the story that waits for it");
  assert.equal(calls.filter((c) => c.path.endsWith("/comment")).length, 1);
  assert.ok(loadPlan(repo, "PLAN-1"));
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/load.js";
import { ReportingConfig } from "../src/config/schema.js";
import { DryRunRunner } from "../src/agents/dryRun.js";
import { FileGate } from "../src/gates/gates.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { loadState, runDir, type RunState } from "../src/orchestrator/state.js";
import { buildDeliveryReport, deliveryReportMarkdown, denialCategory, fmtDuration, type AuditRecordLite, type GuardrailInputs } from "../src/reporting/delivery.js";
import { HARNESS_ROOT, tempRepo } from "./helpers.js";

const T = (h: number) => new Date(Date.UTC(2026, 11, 14, 9, 0) + h * 3_600_000).toISOString();
const STAGES = ["intake", "discovery", "design", "test", "build", "review", "release"] as const;

function state(): RunState {
  return {
    runId: "MYHLTH-5-R1", issueKey: "MYHLTH-5", requestedBy: "dev@example.com", status: "waiting-gate", tier: "high", tierReasons: [],
    baseRef: "abc", branch: "agenticrig/MYHLTH-5-x",
    stages: Object.fromEntries(STAGES.map((id) => [id, { status: "passed", attempts: 1, costUsd: 0.25 }])) as RunState["stages"],
    gates: { spec: { status: "approved", by: "po@example.com", at: T(1) }, design: { status: "approved", by: "po@example.com", at: T(2) }, release: { status: "approved", by: "rel@example.com", at: T(6) } },
    filePlan: [], questions: [], costUsd: 2.0, startedAt: T(0), updatedAt: T(6),
    criteria: [{ id: "AC1", criterion: "a", tests: ["t"], covered: true }, { id: "AC2", criterion: "b", tests: ["t"], covered: true }, { id: "AC3", criterion: "c", tests: [], covered: false }, { id: "AC4", criterion: "d", tests: ["t"], covered: true }],
    reworks: [{ from: "intake", by: "po@example.com", reason: "decisions", at: T(3), costBefore: 1.5 }],
  };
}

function audit(): AuditRecordLite[] {
  const r = (type: string, h: number, extra: Record<string, unknown> = {}) => ({ type, runId: "MYHLTH-5-R1", at: T(h), ...extra });
  const out: AuditRecordLite[] = [r("run.start", 0)];
  // intake: 2 attempts of 6 min each; the rest one 30-min attempt
  out.push(r("stage.attempt", 0.1, { stage: "intake", attempt: 1 }), r("stage.sensors", 0.2, { stage: "intake" }));
  out.push(r("stage.attempt", 0.2, { stage: "intake", attempt: 2 }), r("stage.sensors", 0.3, { stage: "intake" }));
  out.push(r("gate", 0.3, { gate: "spec", status: "pending" }), r("gate", 1, { gate: "spec", status: "approved", by: "po@example.com" }));
  let h = 1;
  for (const id of ["discovery", "design", "test", "build", "review", "release"]) {
    out.push(r("stage.attempt", h, { stage: id, attempt: 1 }), r("stage.sensors", h + 0.5, { stage: id }));
    h += 0.5;
    if (id === "design") out.push(r("gate", h, { gate: "design", status: "pending" }), r("gate", h + 0.5, { gate: "design", status: "approved", by: "po@example.com" }));
  }
  out.push(r("gate", 5, { gate: "release", status: "pending" }), r("gate", 6, { gate: "release", status: "approved", by: "rel@example.com" }));
  out.push({ type: "stage.attempt", runId: "OTHER-RUN", at: T(0), stage: "build", attempt: 1 }, { type: "stage.sensors", runId: "OTHER-RUN", at: T(50), stage: "build" });
  return out;
}

const cfg = (over: Partial<ReportingConfig> = {}) => ReportingConfig.parse(over);
const item = { key: "MYHLTH-5", summary: "Enhanced patient matching", issueType: "Story", labels: ["phi"], created: T(-48), url: "https://example.atlassian.net/browse/MYHLTH-5" };

test("delivery report: time per stage and gate, lead times, and end-to-end cost from the run's own records", () => {
  const r = buildDeliveryReport({
    state: state(), audit: audit(), item, commits: [{ sha: "c1", at: T(4) }, { sha: "c2", at: T(5) }],
    releases: [{ issueKey: "MYHLTH-2", runId: "R0", releasedAt: T(-24 * 10), issueType: "Bug", labels: [], changeLeadTimeHours: 10 }, { issueKey: "OLD-1", runId: "R", releasedAt: T(-24 * 60), changeLeadTimeHours: 99 }],
    planning: { epicKey: "MYHLTH-1", costUsd: 3, stories: 6 }, stages: [...STAGES], runBudgetUsd: 10,
    cfg: cfg({ humanHourlyRateUsd: 120, reviewMinutesPerGate: 15 }), now: T(6),
  });
  assert.equal(r.elapsedHours, 6);
  assert.equal(fmtDuration(r.agentHours), "3.2 h", "12 min intake + six 30-min stages; other runs ignored");
  assert.equal(r.gateWaitHours, 0.7 + 0.5 + 1);
  assert.equal(r.changeLeadTimeHours, 2, "first commit to release approval");
  assert.equal(r.medianCommitLeadTimeHours, 1.5);
  assert.equal(r.storyLeadTimeHours, 54);
  const intake = r.stages.find((x) => x.stage === "intake")!;
  assert.deepEqual([intake.runs, intake.attempts, intake.firstPass], [1, 2, false]);
  assert.equal(r.quality.firstPassYieldPct, (100 * 6) / 7);
  assert.equal(r.quality.criteriaCovered, 3);
  assert.equal(r.quality.reworks, 1);
  // Cost: $2 model + $0.50 planning share + 3 decisions x 15 min x $120/h = $90
  assert.equal(r.cost.planningShareUsd, 0.5);
  assert.equal(r.cost.humanReviewUsd, 90);
  assert.equal(r.cost.totalUsd, 92.5);
  assert.equal(r.cost.reworkUsd, 0.5);
  assert.equal(r.cost.perCriterionUsd, 92.5 / 4);
  assert.equal(r.cost.budgetUsedPct, 20);
  // Repository: this release and MYHLTH-2 in the 30-day window; OLD-1 is outside it.
  assert.equal(r.repo.releases, 2);
  assert.equal(r.repo.medianChangeLeadTimeHours, 6);
  assert.equal(r.repo.reworkRatePct, 50, "MYHLTH-2 is a Bug: unplanned work");
  assert.equal(r.repo.incidentsMeasured, false);
  assert.equal(r.repo.changeFailRatePct, undefined, "never estimated without incident data");
});

test("with an incident query, change fail rate counts earlier releases only, and recovery time is incident created to resolved", () => {
  const r = buildDeliveryReport({
    state: state(), audit: audit(), item, commits: [], stages: [...STAGES], runBudgetUsd: 10, cfg: cfg(), now: T(6),
    releases: [{ issueKey: "A-1", runId: "a", releasedAt: T(-100) }, { issueKey: "A-2", runId: "b", releasedAt: T(-90) }],
    incidents: { "A-1": [{ key: "INC-1", created: T(-80), resolved: T(-78) }], "A-2": [], "MYHLTH-5": [] },
  });
  assert.equal(r.repo.changeFailRatePct, 50);
  assert.equal(r.repo.recoveryMedianHours, 2);
  assert.equal(r.changeLeadTimeHours, undefined);
});

test("the report page states what is a proxy, what is not measured, and keeps cost basis visible", () => {
  const r = buildDeliveryReport({ state: state(), audit: audit(), item, commits: [{ sha: "c1", at: T(4) }], releases: [], stages: [...STAGES], runBudgetUsd: 10, cfg: cfg(), now: T(6) });
  const md = deliveryReportMarkdown(r, item, { prUrl: "https://github.com/iPAASJedi/MyHealthApp/pull/1" });
  assert.match(md, /Release approval stands in for deployment to production/);
  assert.match(md, /\| Change lead time \| 2\.0 h \|/);
  assert.match(md, /\| Change fail rate \| Not known yet: no time in production \| Not measured \|/);
  assert.match(md, /\| Deployment rework rate \| Planned work \| 0% \|/);
  assert.match(md, /1 release\(s\) in the window: too few to compare with DORA benchmarks/);
  assert.match(md, /\| Human review \(estimate\) \| n\/a \| Set reporting.humanHourlyRateUsd to include it \|/);
  assert.match(md, /\| \*\*End-to-end\*\* \| \*\*\$2\.00\*\* \|/);
  assert.match(md, /\[iPAASJedi\/MyHealthApp\/pull\/1\]/);
  assert.match(md, /\| intake \| passed \| 1 \| 2 \(retried\) \|/);
});

test("approving the release writes the delivery report and previews its Confluence page under the story", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rep-"));
  const cfgText = readFileSync(`${HARNESS_ROOT}agenticrig.config.yaml`, "utf8").replace(/packs:\n(.|\n)*$/, "packs:\n  - packs/core\n  - packs/hls\n") + "\nconfluence:\n  enabled: true\n  spaceKey: MyHealthAp\n";
  writeFileSync(join(dir, "agenticrig.config.yaml"), cfgText);
  const lc = loadConfig(join(dir, "agenticrig.config.yaml"));
  const repo = tempRepo();
  mkdirSync(join(repo, ".agenticrig", "issues"), { recursive: true });
  writeFileSync(join(repo, ".agenticrig", "issues", "REP-1.json"), JSON.stringify({ key: "REP-1", summary: "Add a request handler", description: "Return success for valid requests.", issueType: "Story", status: "To Do", labels: ["phi"], components: [], url: "local:REP-1" }));
  const run = () => new Orchestrator(lc, { runner: new DryRunRunner("REP-1"), gate: new FileGate(runDir(repo, "REP-1")), repo, dryRun: true, log: () => {} }).run("REP-1");
  const approve = (gate: "spec" | "design" | "release") => FileGate.decide(runDir(repo, "REP-1"), gate, { status: "approved", by: "lead@example.com" });
  let s = await run();
  assert.equal(s.tier, "high");
  approve("spec"); s = await run();
  approve("design"); s = await run();
  assert.equal(s.status, "waiting-gate");
  assert.match(s.reason!, /"release"/);
  assert.equal(existsSync(join(runDir(repo, "REP-1"), "delivery-report.json")), false, "not before release approval");
  approve("release"); s = await run();
  assert.equal(s.status, "done", s.reason);
  const rep = JSON.parse(readFileSync(join(runDir(repo, "REP-1"), "delivery-report.json"), "utf8"));
  assert.equal(rep.releasedBy, "lead@example.com");
  assert.equal(rep.repo.releases, 1);
  assert.ok(rep.stages.find((x: { stage: string }) => x.stage === "build").runs === 1);
  const md = readFileSync(join(runDir(repo, "REP-1"), "delivery-report.md"), "utf8");
  assert.match(md, /## DORA software delivery metrics/);
  assert.match(md, /## Guardrails applied during delivery[\s\S]*\| Input screening \| Passed: 1 input\(s\) screened, no findings \|/);
  assert.match(md, /\| Tamper-evident audit log \| Hash chain intact/);
  assert.match(md, /## Guardrails that apply in production[\s\S]*\| No patient data in logs, error bodies or metrics/, "the HLS pack's production controls are listed");
  assert.match(md, /\| Separation of duties \| Held: approvals by lead@example.com/);
  const preview = JSON.parse(readFileSync(join(runDir(repo, "REP-1"), "confluence-preview.json"), "utf8")) as { kind: string; title: string; linkTo: string[] }[];
  const page = preview.find((p) => p.kind === "report")!;
  assert.equal(page.title, "REP-1: Delivery report");
  assert.deepEqual(page.linkTo, ["REP-1"]);
  assert.ok(loadState(repo, "REP-1")?.deliveryReport?.json.endsWith("delivery-report.json"));
  assert.match(readFileSync(join(runDir(repo, "REP-1"), "audit.jsonl"), "utf8"), /"type":"report.delivery"/);
});

test("a decision recorded twice counts once, and conditional cost rows never break the table", () => {
  const a = audit();
  const i = a.findIndex((r) => r.type === "gate" && r.gate === "spec" && r.status === "approved");
  a.splice(i + 1, 0, { type: "gate", runId: "MYHLTH-5-R1", at: T(1.1), gate: "spec", status: "approved", by: "po2@example.com" });
  const s = state();
  delete s.reworks;
  const r = buildDeliveryReport({ state: s, audit: a, item, commits: [], releases: [], stages: [...STAGES], runBudgetUsd: 10, cfg: cfg(), now: T(6) });
  const spec = r.gates.find((g) => g.gate === "spec")!;
  assert.equal(spec.decisions.length, 1);
  assert.equal(spec.decisions[0].by, "po2@example.com");
  const md = deliveryReportMarkdown(r, item);
  const table = md.slice(md.indexOf("## End-to-end cost"), md.indexOf("## Pipeline quality"));
  assert.doesNotMatch(table, /\|\n\n\|/, "no blank line inside the table");
  assert.doesNotMatch(table, /of which rework/);
});

const facts = (over: Partial<GuardrailInputs> = {}): GuardrailInputs => ({
  inputScreening: "block", raiseRiskOnInjectionSignals: true, gatesForTier: ["spec", "design", "release"], readOnlyPaths: 13, protectedPaths: 9,
  patternSensors: ["hipaa-phi-in-logs", "hipaa-identifiers"], auditChain: { ok: true, records: 40 },
  runtime: [
    { id: "phi-not-in-logs", control: "No patient data in logs", rule: "45 CFR 164.312(b)", checkedBy: ["hipaa-phi-in-logs"], inProduction: "Scan the log pipeline", pack: "hls" },
    { id: "access-audit", control: "Access to a record is recorded", checkedBy: [], inProduction: "Audit log reviewed", pack: "hls" },
    { id: "rollback", control: "A rollback path exists", checkedBy: ["release-notes:rollback"], inProduction: "On-call follows it", pack: "core" },
    { id: "monitoring", control: "Signals are defined", checkedBy: ["release-notes:monitoring"], inProduction: "Alerts", pack: "core" },
  ],
  releaseNotes: "# Release notes\n\n## 5. Monitoring\n\n| Signal | Act when |\n| --- | --- |\n| 5xx | above 1% for 5 minutes |\n\n## 7. Risks\n\nNone.\n",
  ...over,
});

test("guard decisions are grouped by the rule that made them", () => {
  assert.equal(denialCategory('"tail -40" is not on this stage\'s command allow-list: npm test.'), "command allow-list");
  assert.equal(denialCategory("test/a.test.ts: tests are owned by the test stage and the build stage cannot change them."), "test ownership");
  assert.equal(denialCategory("CLAUDE.md: agent guidance and pipeline configuration (CLAUDE.md, prompts) are read-only for every agent."), "read-only guidance");
  assert.equal(denialCategory("src/x.ts is outside this stage's write scope (test/**)."), "write scope");
  assert.equal(denialCategory("Write blocked before it happened:\nhipaa-phi-in-logs line 3"), "sensitive content in a write");
  assert.equal(denialCategory('Skill "x" is not enabled for stage "build". Enabled: a.'), "skill allow-list");
  assert.equal(denialCategory(".env is a protected path (harness config, secrets or VCS internals)."), "protected or outside paths");
});

test("guardrails: what acted during delivery, and what production must keep, from the run's own records", () => {
  const a = audit();
  const r_ = (type: string, extra: Record<string, unknown>) => ({ type, runId: "MYHLTH-5-R1", at: T(2), ...extra });
  a.push(r_("input.screened", { sources: 2, hits: 0, signals: 0 }));
  a.push(r_("tool.pre", { stage: "test", tool: "Bash", allowed: false, reason: '"tail -40" is not on this stage\'s command allow-list: npm test.' }));
  a.push(r_("tool.pre", { stage: "build", tool: "Write", allowed: false, reason: "test/a.test.ts: tests are owned by the test stage and the build stage cannot change them." }));
  a.push(r_("tool.pre", { stage: "build", tool: "Write", allowed: false, reason: "Write blocked before it happened:\nhipaa-phi-in-logs: src/log.ts line 3" }));
  a.push(r_("tool.pre", { stage: "build", tool: "Read", allowed: true }));
  a.push(r_("stage.sensors", { stage: "build", results: [{ name: "pack-patterns", ok: false }, { name: "secrets", ok: true }] }));
  a.push(r_("stage.sensors", { stage: "build", results: [{ name: "pack-patterns", ok: true }, { name: "secrets", ok: true }] }));
  a.push(r_("confluence.published", {}), r_("confluence.blocked", {}), r_("jira.validation-comment", {}));
  const r = buildDeliveryReport({ state: state(), audit: a, item, commits: [], releases: [], stages: [...STAGES], runBudgetUsd: 10, cfg: cfg(), now: T(6), guardrails: facts() });
  const row = (n: string) => r.guardrails!.delivery.find((x) => x.name === n)!.result;
  assert.equal(row("Input screening"), "Passed: 2 input(s) screened, no findings");
  assert.equal(row("Tool guard"), "4 tool call(s) checked, 3 blocked (command allow-list 1, test ownership 1, sensitive content in a write 1)");
  assert.equal(row("Pack content patterns (e.g. HIPAA)"), "Failed 1 of 2 runs, fixed before release (build); 1 write(s) blocked before they happened");
  assert.match(row("Tests first, owned by the test stage"), /1 attempt\(s\) to change tests from the build stage blocked/);
  assert.match(row("Separation of duties"), /^Held: approvals by po@example.com, rel@example.com; run started by dev@example.com/);
  assert.equal(row("Outbound screening and redaction"), "1 Confluence update(s), 1 blocked; 1 Jira report(s) redacted");
  const prod = (c: string) => r.guardrails!.production.find((x) => x.control === c)!.beforeRelease;
  assert.equal(prod("No patient data in logs"), "hipaa-phi-in-logs: Failed 1 of 2 runs, fixed before release (build); 1 write(s) blocked before they happened");
  assert.equal(prod("Access to a record is recorded"), "No automated check: confirm in review");
  assert.equal(prod("Signals are defined"), "Release notes have a monitoring section");
  assert.equal(prod("A rollback path exists"), "Missing: no rollback section in the release notes");
  assert.deepEqual(r.guardrails!.releaseNotes.map((n) => n.title), ["Monitoring"]);
  const md = deliveryReportMarkdown(r, item);
  assert.match(md, /AgenticRig does not observe production/);
  assert.match(md, /### From the release notes: Monitoring\n\n\| Signal \| Act when \|/);
  assert.match(md, /\| Separation of duties \|/);
});

test("a requester who approved their own gate, a broken audit chain and missing release notes are reported, not hidden", () => {
  const s = state();
  s.requestedBy = "po@example.com";
  const r = buildDeliveryReport({ state: s, audit: audit(), item, commits: [], releases: [], stages: [...STAGES], runBudgetUsd: 10, cfg: cfg(), now: T(6), guardrails: facts({ auditChain: { ok: false, records: 12 }, releaseNotes: undefined }) });
  const row = (n: string) => r.guardrails!.delivery.find((x) => x.name === n)!.result;
  assert.match(row("Separation of duties"), /^Not held: po@example.com approved a gate of a run they started/);
  assert.match(row("Tamper-evident audit log"), /BROKEN/);
  assert.match(deliveryReportMarkdown(r, item), /The release notes have no monitoring or rollback section/);
});

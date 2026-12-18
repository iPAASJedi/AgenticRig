/**
 * Delivery report for one story, written when its release is approved: DORA software delivery metrics
 * (for the change, and for the repository over a window) plus the end-to-end time and cost of the pipeline.
 *
 * AgenticRig approves releases; it does not deploy. Until a deploy event is connected, release approval
 * stands in for "deployed to production", and the report says so. Production instability (change fail
 * rate, failed deployment recovery time) needs incident data: it is reported only when an incident query
 * is configured, and never estimated.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ReportingConfig, StageId } from "../config/schema.js";
import type { RunState } from "../orchestrator/state.js";

export interface AuditRecordLite { type: string; runId: string; at: string; stage?: string; gate?: string; status?: string; by?: string; attempt?: number; [k: string]: unknown }

/** What each released story records about itself, so later reports can compute repository metrics. */
export interface ReleaseRecord {
  issueKey: string;
  runId: string;
  releasedAt: string;
  issueType?: string;
  labels?: string[];
  changeLeadTimeHours?: number;
  costUsd?: number;
}

export interface Incident { key: string; created: string; resolved?: string }

export interface ReportInput {
  state: RunState;
  audit: AuditRecordLite[];
  item: { key: string; summary: string; issueType: string; labels: string[]; created?: string; url: string };
  /** Commits on the run's branch, oldest first. */
  commits: { sha: string; at: string }[];
  /** Earlier releases in this repository (not this one). */
  releases: ReleaseRecord[];
  /** The share of an epic's planning cost that falls to this story, when it was planned by AgenticRig. */
  planning?: { epicKey: string; costUsd: number; stories: number };
  /** Incidents per released story, when reporting.incidentJql is set; absent means not measured. */
  incidents?: Record<string, Incident[]>;
  stages: StageId[];
  runBudgetUsd: number;
  /** Facts about the guardrails in force; absent leaves the guardrail sections out. */
  guardrails?: GuardrailInputs;
  cfg: ReportingConfig;
  now: string;
}

export interface RuntimeGuardrail { id: string; control: string; rule?: string; checkedBy: string[]; inProduction: string; pack: string }

export interface GuardrailInputs {
  inputScreening: "block" | "warn" | "off";
  raiseRiskOnInjectionSignals: boolean;
  gatesForTier: string[];
  readOnlyPaths: number;
  protectedPaths: number;
  /** Pattern sensors from packs; they run together as the "pack-patterns" check. */
  patternSensors: string[];
  runtime: RuntimeGuardrail[];
  auditChain: { ok: boolean; records: number };
  releaseNotes?: string;
  /** Agent memory used by the run (absent when memory neither records nor recalls). */
  memory?: MemoryFacts;
}

export interface MemoryFacts {
  enabled: boolean;
  off: boolean;
  snapshot?: string;
  pitfallsShown: number;
  lessonsShown: string[];
  recurred: number;
  recorded: number;
  windowDays: number;
  lessonsProposed: number;
  lessonsApproved: number;
  lessonsRejected: number;
}

export interface GuardrailRow { name: string; result: string; how: string }
export interface ProductionRow { control: string; rule?: string; pack: string; beforeRelease: string; inProduction: string }

export interface StageRow { stage: StageId; status: string; runs: number; attempts: number; agentMinutes: number; costUsd: number; firstPass: boolean }
export interface GateRow { gate: string; decisions: { status: string; by?: string; requestedAt?: string; decidedAt: string; waitMinutes?: number }[] }

export interface DeliveryReport {
  issueKey: string;
  runId: string;
  releasedAt: string;
  releasedBy?: string;
  elapsedHours: number;
  agentHours: number;
  gateWaitHours: number;
  otherHours: number;
  storyLeadTimeHours?: number;
  changeLeadTimeHours?: number;
  medianCommitLeadTimeHours?: number;
  stages: StageRow[];
  gates: GateRow[];
  cost: { modelUsd: number; reworkUsd?: number; planningShareUsd?: number; humanReviewUsd?: number; humanReviewBasis?: string; totalUsd: number; perCriterionUsd?: number; budgetUsedPct: number };
  quality: { firstPassYieldPct: number; attempts: number; guardBlocks: number; gateRejections: number; reworks: number; afterStepFailures: number; criteria: number; criteriaCovered: number };
  repo: {
    windowDays: number;
    releases: number;
    perWeek: number;
    medianChangeLeadTimeHours?: number;
    reworkRatePct: number;
    changeFailRatePct?: number;
    recoveryMedianHours?: number;
    incidentsMeasured: boolean;
  };
  thisChangeIsRework: boolean;
  record: ReleaseRecord;
  guardrails?: { delivery: GuardrailRow[]; production: ProductionRow[]; releaseNotes: { title: string; body: string }[] };
}

const ms = (a: string, b: string) => new Date(b).getTime() - new Date(a).getTime();
const hours = (a: string, b: string) => ms(a, b) / 3_600_000;
const median = (xs: number[]) => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export function isRework(item: { issueType: string; labels: string[] }, cfg: ReportingConfig): boolean {
  return cfg.reworkIssueTypes.some((t) => t.toLowerCase() === item.issueType.toLowerCase())
    || item.labels.some((l) => cfg.reworkLabels.some((r) => r.toLowerCase() === l.toLowerCase()));
}

export function buildDeliveryReport(inp: ReportInput): DeliveryReport {
  const s = inp.state;
  const audit = inp.audit.filter((r) => r.runId === s.runId);
  const releasedAt = s.gates.release?.status === "approved" && s.gates.release.at ? s.gates.release.at : inp.now;
  const start = audit.find((r) => r.type === "run.start")?.at ?? s.startedAt;

  // Agent time: each attempt runs from its stage.attempt record to the stage.sensors record that closes it.
  const stages: StageRow[] = inp.stages.map((id) => {
    let open: string | undefined, minutes = 0, attempts = 0, runs = 0;
    for (const r of audit) {
      if (r.stage !== id) continue;
      if (r.type === "stage.attempt") { open = r.at; attempts++; if (r.attempt === 1) runs++; }
      else if (r.type === "stage.sensors" && open) { minutes += ms(open, r.at) / 60_000; open = undefined; }
    }
    const st = s.stages[id];
    const firstPass = runs > 0 && attempts === runs && st?.status === "passed";
    return { stage: id, status: st?.status ?? "not run", runs, attempts, agentMinutes: minutes, costUsd: st?.costUsd ?? 0, firstPass };
  });

  // Gate waits: from the request (pending) to the decision, for each decision.
  const gates = new Map<string, GateRow>();
  const opened = new Map<string, string>();
  for (const r of audit) {
    if (r.type !== "gate" || !r.gate) continue;
    const row = gates.get(r.gate) ?? { gate: r.gate, decisions: [] };
    gates.set(r.gate, row);
    if (r.status === "pending") { if (!opened.has(r.gate)) opened.set(r.gate, r.at); continue; }
    const req = opened.get(r.gate);
    const prev = row.decisions[row.decisions.length - 1];
    if (!req && prev && prev.status === r.status) {
      // The same decision recorded again (e.g. re-approved to fix the approver's name): one decision, latest name.
      prev.by = r.by ?? prev.by;
      continue;
    }
    row.decisions.push({ status: String(r.status), by: r.by, requestedAt: req, decidedAt: r.at, waitMinutes: req ? ms(req, r.at) / 60_000 : undefined });
    opened.delete(r.gate);
  }
  const gateRows = [...gates.values()].filter((g) => g.decisions.length);

  const elapsedHours = Math.max(0, hours(start, releasedAt));
  const agentHours = stages.reduce((n, x) => n + x.agentMinutes, 0) / 60;
  const gateWaitHours = gateRows.flatMap((g) => g.decisions).reduce((n, d) => n + (d.waitMinutes ?? 0), 0) / 60;
  const otherHours = Math.max(0, elapsedHours - agentHours - gateWaitHours);

  const commitLeads = inp.commits.map((c) => hours(c.at, releasedAt)).filter((h) => h >= 0);
  const changeLeadTimeHours = commitLeads.length ? commitLeads[0] : undefined;

  // Cost: model spend from the run, plus what the run does not see by itself.
  const decisions = gateRows.flatMap((g) => g.decisions).length;
  const modelUsd = s.costUsd;
  const firstRework = s.reworks?.[0];
  const reworkUsd = firstRework?.costBefore !== undefined ? Math.max(0, s.costUsd - firstRework.costBefore) : undefined;
  const planningShareUsd = inp.planning && inp.planning.stories ? inp.planning.costUsd / inp.planning.stories : undefined;
  const rate = inp.cfg.humanHourlyRateUsd;
  const humanReviewUsd = rate !== undefined ? decisions * (inp.cfg.reviewMinutesPerGate / 60) * rate : undefined;
  const totalUsd = modelUsd + (planningShareUsd ?? 0) + (humanReviewUsd ?? 0);
  const criteria = s.criteria.length, covered = s.criteria.filter((c) => c.covered).length;

  const ran = stages.filter((x) => x.runs > 0);
  const quality = {
    firstPassYieldPct: ran.length ? (100 * ran.filter((x) => x.firstPass).length) / ran.length : 0,
    attempts: stages.reduce((n, x) => n + x.attempts, 0),
    guardBlocks: Object.values(s.stages).reduce((n, x) => n + (x?.denials?.length ?? 0), 0),
    gateRejections: gateRows.flatMap((g) => g.decisions).filter((d) => d.status === "rejected").length,
    reworks: s.reworks?.length ?? (s.rework ? 1 : 0),
    afterStepFailures: audit.filter((r) => r.type === "stage.after-failed").length,
    criteria, criteriaCovered: covered,
  };

  const thisChangeIsRework = isRework(inp.item, inp.cfg);
  const record: ReleaseRecord = { issueKey: s.issueKey, runId: s.runId, releasedAt, issueType: inp.item.issueType, labels: inp.item.labels, changeLeadTimeHours, costUsd: modelUsd };

  // Repository view over the window: this release plus earlier ones.
  const since = new Date(new Date(inp.now).getTime() - inp.cfg.windowDays * 86_400_000).toISOString();
  const inWindow = [...inp.releases.filter((r) => r.issueKey !== s.issueKey && r.releasedAt >= since), record];
  const leadTimes = inWindow.map((r) => r.changeLeadTimeHours).filter((h): h is number => h !== undefined);
  const reworkCount = inWindow.filter((r) => isRework({ issueType: r.issueType ?? "", labels: r.labels ?? [] }, inp.cfg)).length;
  let changeFailRatePct: number | undefined, recoveryMedianHours: number | undefined;
  if (inp.incidents) {
    // Only earlier releases have had time in production; this one is excluded until it has.
    const earlier = inWindow.filter((r) => r.issueKey !== s.issueKey);
    if (earlier.length) changeFailRatePct = (100 * earlier.filter((r) => (inp.incidents![r.issueKey] ?? []).length).length) / earlier.length;
    recoveryMedianHours = median(Object.values(inp.incidents).flat().filter((i) => i.resolved).map((i) => hours(i.created, i.resolved!)));
  }

  const guardrails = inp.guardrails ? guardrailSections(inp, audit, gateRows) : undefined;

  return {
    guardrails,
    issueKey: s.issueKey, runId: s.runId, releasedAt, releasedBy: s.gates.release?.by,
    elapsedHours, agentHours, gateWaitHours, otherHours,
    storyLeadTimeHours: inp.item.created ? Math.max(0, hours(inp.item.created, releasedAt)) : undefined,
    changeLeadTimeHours, medianCommitLeadTimeHours: median(commitLeads),
    stages, gates: gateRows,
    cost: {
      modelUsd, reworkUsd, planningShareUsd, humanReviewUsd,
      humanReviewBasis: rate !== undefined ? `${decisions} gate decision(s) x ${inp.cfg.reviewMinutesPerGate} min x $${rate}/h` : undefined,
      totalUsd, perCriterionUsd: criteria ? totalUsd / criteria : undefined,
      budgetUsedPct: inp.runBudgetUsd ? (100 * modelUsd) / inp.runBudgetUsd : 0,
    },
    quality,
    repo: {
      windowDays: inp.cfg.windowDays, releases: inWindow.length, perWeek: inWindow.length / (inp.cfg.windowDays / 7),
      medianChangeLeadTimeHours: median(leadTimes), reworkRatePct: (100 * reworkCount) / inWindow.length,
      changeFailRatePct, recoveryMedianHours, incidentsMeasured: !!inp.incidents,
    },
    thisChangeIsRework, record,
  };
}

/** Which kind of guard decision a denial was, from its reason. */
export function denialCategory(reason: string): string {
  if (/Skill .*not enabled|full skill name/i.test(reason)) return "skill allow-list";
  if (/tests are owned by the test stage/i.test(reason)) return "test ownership";
  if (/agent guidance and pipeline configuration/i.test(reason)) return "read-only guidance";
  if (/protected path|outside the repository|leaves the repository/i.test(reason)) return "protected or outside paths";
  if (/write scope|is read-only/i.test(reason)) return "write scope";
  if (/Write blocked before it happened/i.test(reason)) return "sensitive content in a write";
  if (/valid FHIR/i.test(reason)) return "FHIR validation on write";
  if (/allow-list|shell commands|Command substitution|blocked by harness policy/i.test(reason)) return "command allow-list";
  return "other";
}

/** Sections in release notes, by heading (numbering dropped). */
export function noteSections(md: string): { title: string; body: string }[] {
  const out: { title: string; body: string }[] = [];
  const parts = md.split(/^## /m).slice(1);
  for (const p of parts) {
    const nl = p.indexOf("\n");
    out.push({ title: p.slice(0, nl < 0 ? undefined : nl).replace(/^\d+[.)]\s*/, "").trim(), body: nl < 0 ? "" : p.slice(nl + 1).trim() });
  }
  return out;
}

function guardrailSections(inp: ReportInput, audit: AuditRecordLite[], gateRows: GateRow[]): NonNullable<DeliveryReport["guardrails"]> {
  const g = inp.guardrails!;
  const s = inp.state;
  const of = (type: string) => audit.filter((r) => r.type === type);

  // Checks after each attempt: how often each ran and failed, and on which stages.
  const checks = new Map<string, { runs: number; fails: number; stages: Set<string> }>();
  for (const r of of("stage.sensors")) {
    for (const x of (r.results as { name: string; ok: boolean }[] | undefined) ?? []) {
      const c = checks.get(x.name) ?? { runs: 0, fails: 0, stages: new Set<string>() };
      c.runs++; if (!x.ok) c.fails++; if (r.stage) c.stages.add(r.stage);
      checks.set(x.name, c);
    }
  }
  const denials = of("tool.pre").filter((r) => r.allowed === false).map((r) => String(r.reason ?? ""));
  const byCat = new Map<string, number>();
  for (const d of denials) byCat.set(denialCategory(d), (byCat.get(denialCategory(d)) ?? 0) + 1);
  const cat = (...names: string[]) => names.reduce((n, k) => n + (byCat.get(k) ?? 0), 0);
  const runs = (n: number) => `${n} run${n === 1 ? "" : "s"}`;
  const checkResult = (name: string, extraBlocks = 0): string => {
    const c = checks.get(name);
    const blocks = extraBlocks ? `; ${extraBlocks} write(s) blocked before they happened` : "";
    if (!c) return extraBlocks ? `Blocked ${extraBlocks} write(s)` : "Not run in this pipeline";
    const where = [...c.stages].join(", ");
    return c.fails ? `Failed ${c.fails} of ${runs(c.runs)}, fixed before release (${where})${blocks}` : `Passed (${runs(c.runs)}: ${where})${blocks}`;
  };
  const notes = g.releaseNotes ? noteSections(g.releaseNotes) : [];
  const noteHas = (word: string) => notes.some((n) => new RegExp(word, "i").test(n.title) && n.body.length > 20);

  const screened = of("input.screened")[0];
  const signals = of("input.injection-signals").flatMap((r) => (r.signals as unknown[]) ?? []);
  const inputResult = of("input.blocked").length ? "Blocked a work item with possible sensitive data before any model call"
    : of("input.warning").length ? "Warned about possible sensitive data (warn mode)"
      : g.inputScreening === "off" ? "Off"
        : screened ? `Passed: ${screened.sources} input(s) screened, no findings` : "Passed: no findings recorded";
  const jiraReads = of("tool.pre").filter((r) => /jira/i.test(String(r.tool)) && r.allowed !== false).length;
  const approvers = [...new Set(gateRows.flatMap((x) => x.decisions).filter((d) => d.status === "approved").map((d) => d.by).filter(Boolean))] as string[];
  const separated = !approvers.includes(s.requestedBy);
  const pages = of("confluence.published").length, blockedPages = of("confluence.blocked").length;
  const skills = new Set(Object.values(s.stages).flatMap((x) => x?.skillsUsed ?? []));
  const killed = audit.some((r) => r.type === "run.killed");
  const categories = [...byCat].map(([k, n]) => `${k} ${n}`).join(", ");

  const delivery: GuardrailRow[] = [
    { name: "Input screening", result: inputResult, how: `Secrets and patient-data patterns checked in the issue text and comments before any model call (mode: ${g.inputScreening})` },
    { name: "Prompt-injection signals", result: signals.length ? `${signals.length} signal(s)${g.raiseRiskOnInjectionSignals ? "; run raised to high risk" : ""}` : "None found", how: "Instruction-like text in Jira content raises the run to high risk so every gate applies" },
    { name: "Risk tier and human gates", result: `${s.tier}: gates ${g.gatesForTier.join(", ") || "none"}`, how: s.tierReasons.join("; ") || "Default tier" },
    { name: "Untrusted content fenced", result: `Jira text fenced as data in every prompt${jiraReads ? `; ${jiraReads} Jira read(s) fenced and redacted` : ""}`, how: "Content written by people is marked as data, never instructions" },
    { name: "Tool guard", result: `${of("tool.pre").length} tool call(s) checked, ${denials.length} blocked${categories ? ` (${categories})` : ""}`, how: "Every tool call is checked against the stage's tools, commands, write scope and skills before it runs" },
    { name: "Write scope, read-only guidance, protected paths", result: `${cat("write scope", "read-only guidance", "protected or outside paths")} write(s) blocked; drift check: ${checkResult("drift")}`, how: `Each stage writes only its own files; ${g.readOnlyPaths} read-only and ${g.protectedPaths} protected path patterns` },
    { name: "Skills allow-list", result: `${skills.size} skill(s) used${cat("skill allow-list") ? `; ${cat("skill allow-list")} refused` : ""}`, how: "Each stage may load only the skills configured for it" },
    { name: "Secrets check", result: checkResult("secrets"), how: "Scans every changed file for keys, tokens and passwords" },
    { name: "Pack content patterns (e.g. HIPAA)", result: g.patternSensors.length ? checkResult("pack-patterns", cat("sensitive content in a write")) : "Not enabled: no pack adds pattern sensors", how: g.patternSensors.length ? `Checked in every changed file and before every write: ${g.patternSensors.join(", ")}` : "Enable a compliance pack (e.g. packs/hls) to add them" },
    { name: "FHIR R4 validation", result: checkResult("fhir-r4", cat("FHIR validation on write")), how: "FHIR JSON is validated before it is written and after each stage" },
    { name: "Tests first, owned by the test stage", result: `Red before code: ${checkResult("tests-red")}. Green after: ${checkResult("tests-green")}${cat("test ownership") ? `. ${cat("test ownership")} attempt(s) to change tests from the build stage blocked` : ""}`, how: "Tests fail before the code exists; the build stage cannot change them" },
    { name: "Design contract", result: checkResult("design-contract"), how: "The design's file plan stays inside agreed paths and covers the spec's criteria" },
    { name: "Independent review", result: `Review ${s.stages.review?.status ?? "not run"}; ${s.criteria.filter((c) => c.covered).length} of ${s.criteria.length} criteria covered by passing tests`, how: "A separate agent with read-only tools checks the change against the spec" },
    { name: "Separation of duties", result: separated ? `Held: approvals by ${approvers.join(", ") || "nobody yet"}; run started by ${s.requestedBy}` : `Not held: ${s.requestedBy} approved a gate of a run they started`, how: "Whoever starts a high-risk run cannot approve its gates" },
    { name: "Harness-only actions", result: `${s.commit ? `Commit ${s.commit.slice(0, 7)}` : "No commit"}${s.pullRequestUrl ? ", pull request" : ""}, Jira and Confluence updates made by the harness after checks`, how: "Agents have no tools to commit, push, or write to Jira or Confluence" },
    { name: "Outbound screening and redaction", result: `${pages} Confluence update(s), ${blockedPages} blocked; ${of("jira.validation-comment").length} Jira report(s) redacted`, how: "Pages and comments are screened for secrets and patient data before they leave the harness" },
    { name: "Budget and kill switch", result: `$${s.costUsd.toFixed(2)} of $${inp.runBudgetUsd.toFixed(2)}; kill switch ${killed ? "used" : "not used"}`, how: "The run stops when the budget is spent or a KILL file appears" },
    ...(g.memory ? [{
      name: "Agent memory",
      result: g.memory.enabled && !g.memory.off
        ? `Snapshot ${g.memory.snapshot?.slice(0, 12) ?? "none"}: ${g.memory.pitfallsShown} pitfall(s) and ${g.memory.lessonsShown.length} lesson(s)${g.memory.lessonsShown.length ? ` (${g.memory.lessonsShown.join(", ")})` : ""} shown; ${g.memory.recurred} pitfall(s) recurred despite being shown; ${g.memory.recorded} episode(s) recorded. Lessons in the last ${g.memory.windowDays} days: ${g.memory.lessonsProposed} proposed, ${g.memory.lessonsApproved} approved, ${g.memory.lessonsRejected} rejected`
        : `${g.memory.off ? "Switched off" : "Not enabled"}; ${g.memory.recorded} episode(s) recorded for later runs`,
      how: "Owned by the harness: episodes come from audit records, never agent text; lessons reach agents only after a person approves them; both are fenced as data below the spec",
    }] : []),
    { name: "Tamper-evident audit log", result: g.auditChain.ok ? `Hash chain intact (${g.auditChain.records} records)` : "Hash chain BROKEN: investigate before relying on this report", how: "Every action is appended to a hash-chained log" },
  ];

  const sensorFor = (n: string) => (g.patternSensors.includes(n) ? "pack-patterns" : n);
  const production: ProductionRow[] = g.runtime.map((r) => {
    let before: string;
    if (!r.checkedBy.length) before = "No automated check: confirm in review";
    else {
      before = r.checkedBy.map((c) => {
        const m = c.match(/^release-notes:(.+)$/);
        if (m) return noteHas(m[1]) ? `Release notes have a ${m[1]} section` : `Missing: no ${m[1]} section in the release notes`;
        const name = sensorFor(c);
        const res = checkResult(name, name === "pack-patterns" ? cat("sensitive content in a write") : name === "fhir-r4" ? cat("FHIR validation on write") : 0);
        return `${c}: ${res}`;
      }).join("; ");
    }
    return { control: r.control, rule: r.rule, pack: r.pack, beforeRelease: before, inProduction: r.inProduction };
  });

  return { delivery, production, releaseNotes: notes.filter((n) => /monitor|rollback|roll back/i.test(n.title)) };
}

export function fmtDuration(h: number | undefined): string {
  if (h === undefined || Number.isNaN(h)) return "n/a";
  if (h < 1) return `${Math.round(h * 60)} min`;
  if (h < 48) return `${h.toFixed(1)} h`;
  return `${(h / 24).toFixed(1)} days`;
}
const usd = (n: number | undefined) => (n === undefined ? "n/a" : `$${n.toFixed(2)}`);
const cell = (t: string) => t.replace(/\|/g, "\\|").replace(/\n+/g, " ");
const pct = (n: number | undefined) => (n === undefined ? "n/a" : `${Math.round(n)}%`);

export function deliveryReportMarkdown(r: DeliveryReport, item: { key: string; summary: string; url: string }, extras: { prUrl?: string; storyPage?: string; designPage?: string } = {}): string {
  const small = r.repo.releases < 5;
  const L: (string | null)[] = [
    `# ${item.key}: Delivery report`,
    "",
    `**${item.key}: ${item.summary}** was approved for release${r.releasedBy ? ` by ${r.releasedBy}` : ""} on ${r.releasedAt.slice(0, 16).replace("T", " ")} UTC. `
      + `From run start to release approval took ${fmtDuration(r.elapsedHours)}: agents worked for ${fmtDuration(r.agentHours)}, `
      + `people took ${fmtDuration(r.gateWaitHours)} to decide ${r.gates.reduce((n, g) => n + g.decisions.length, 0)} gate(s), and ${fmtDuration(r.otherHours)} passed between steps. `
      + `Model cost ${usd(r.cost.modelUsd)}; end-to-end cost ${usd(r.cost.totalUsd)}${r.cost.humanReviewUsd === undefined ? " (model and planning only; no human rate is configured)" : ""}.`,
    "",
    [extras.prUrl ? `Pull request: [${extras.prUrl.replace(/^https:\/\/github\.com\//, "")}](${extras.prUrl})` : "", extras.storyPage ? `[Story](${extras.storyPage})` : "", extras.designPage ? `[Solution design](${extras.designPage})` : ""].filter(Boolean).join(" | "),
    "",
    "## DORA software delivery metrics",
    "",
    "> AgenticRig approves releases; it does not deploy. Release approval stands in for deployment to production until a deploy event is connected. Instability metrics need production incident data and are never estimated.",
    "",
    `| Metric | This change | Repository, last ${r.repo.windowDays} days | How it is measured |`,
    "| --- | --- | --- | --- |",
    `| Change lead time | ${fmtDuration(r.changeLeadTimeHours)} | ${fmtDuration(r.repo.medianChangeLeadTimeHours)} (median) | First commit on the run's branch to release approval${r.medianCommitLeadTimeHours !== undefined ? `; median over this change's commits ${fmtDuration(r.medianCommitLeadTimeHours)}` : ""} |`,
    `| Deployment frequency | 1 release | ${r.repo.releases} release(s), ${r.repo.perWeek.toFixed(1)} per week | Release approvals through AgenticRig in this repository |`,
    `| Change fail rate | Not known yet: no time in production | ${r.repo.incidentsMeasured ? pct(r.repo.changeFailRatePct) : "Not measured"} | ${r.repo.incidentsMeasured ? "Earlier releases with at least one linked incident (reporting.incidentJql)" : "Set reporting.incidentJql to count incidents linked to released stories"} |`,
    `| Failed deployment recovery time | Not known yet | ${r.repo.incidentsMeasured ? fmtDuration(r.repo.recoveryMedianHours) + " (median)" : "Not measured"} | ${r.repo.incidentsMeasured ? "Incident created to resolved" : "Needs incident data, as above"} |`,
    `| Deployment rework rate | ${r.thisChangeIsRework ? "Unplanned (fix)" : "Planned work"} | ${pct(r.repo.reworkRatePct)} | Releases whose issue type or label marks a fix (reporting.reworkIssueTypes, reworkLabels) |`,
    "",
    small ? `_${r.repo.releases} release(s) in the window: too few to compare with DORA benchmarks. Read these as a baseline._` : "",
    r.storyLeadTimeHours !== undefined ? `Story lead time (Jira issue created to release approval): ${fmtDuration(r.storyLeadTimeHours)}.` : "",
    "",
    ...(r.guardrails ? [
      "## Guardrails applied during delivery",
      "",
      "What the harness enforced on this change, from the run's audit log and checks.",
      "",
      "| Guardrail | Result in this run | How it works |",
      "| --- | --- | --- |",
      ...r.guardrails.delivery.map((x) => `| ${x.name} | ${cell(x.result)} | ${cell(x.how)} |`),
      "",
      "## Guardrails that apply in production",
      "",
      "> AgenticRig does not observe production. These are the controls the released change relies on, with the check that covered each before release and what production must do to keep it.",
      "",
      "| Control | Rule | Checked before release | In production |",
      "| --- | --- | --- | --- |",
      ...(r.guardrails.production.length ? r.guardrails.production.map((x) => `| ${cell(x.control)} | ${x.rule ?? ""} | ${cell(x.beforeRelease)} | ${cell(x.inProduction)} |`) : ["| No production guardrails are declared by the enabled packs | | | |"]),
      "",
      ...(r.guardrails.releaseNotes.length
        ? r.guardrails.releaseNotes.flatMap((n) => [`### From the release notes: ${n.title}`, "", n.body.replace(/^(#{1,6}) /gm, (_m, h: string) => `${"#".repeat(Math.min(6, h.length + 2))} `), ""])
        : ["_The release notes have no monitoring or rollback section: production has no agreed signals or way back for this change._", ""]),
    ] : []),
    "## Time and cost by stage",
    "",
    "| Stage | Status | Runs | Attempts | Agent time | Model cost |",
    "| --- | --- | --- | --- | --- | --- |",
    ...r.stages.map((x) => `| ${x.stage} | ${x.status} | ${x.runs} | ${x.attempts}${x.runs && !x.firstPass ? " (retried)" : ""} | ${fmtDuration(x.agentMinutes / 60)} | ${usd(x.costUsd)} |`),
    `| **Total** | | | ${r.quality.attempts} | ${fmtDuration(r.agentHours)} | ${usd(r.cost.modelUsd)} |`,
    "",
    "## Human decisions",
    "",
    "| Gate | Decision | By | Waited |",
    "| --- | --- | --- | --- |",
    ...(r.gates.length ? r.gates.flatMap((g) => g.decisions.map((d) => `| ${g.gate} | ${d.status} | ${d.by ?? ""} | ${fmtDuration(d.waitMinutes === undefined ? undefined : d.waitMinutes / 60)} |`)) : ["| none | | | |"]),
    "",
    "## End-to-end cost",
    "",
    "| Item | Amount | Basis |",
    "| --- | --- | --- |",
    `| Model spend, all stages | ${usd(r.cost.modelUsd)} | Reported by the Agent SDK for every attempt, including retries and reruns |`,
    r.cost.reworkUsd !== undefined ? `| of which rework | ${usd(r.cost.reworkUsd)} | Spend after the first rework request |` : null,
    `| Planning share | ${usd(r.cost.planningShareUsd)} | ${r.cost.planningShareUsd !== undefined ? "Epic planning cost divided by the stories it produced" : "Story was not planned by AgenticRig"} |`,
    `| Human review (estimate) | ${usd(r.cost.humanReviewUsd)} | ${r.cost.humanReviewBasis ?? "Set reporting.humanHourlyRateUsd to include it"} |`,
    `| **End-to-end** | **${usd(r.cost.totalUsd)}** | Sum of the rows above |`,
    `| Per acceptance criterion | ${usd(r.cost.perCriterionUsd)} | ${r.quality.criteria} criteria |`,
    `| Run budget used | ${pct(r.cost.budgetUsedPct)} | Of the configured run budget |`,
    "",
    "## Pipeline quality (not DORA)",
    "",
    `- First-pass yield: ${pct(r.quality.firstPassYieldPct)} of stages passed every check on their first attempt.`,
    `- Attempts: ${r.quality.attempts}. Actions blocked by the guard: ${r.quality.guardBlocks}.`,
    `- Gate rejections: ${r.quality.gateRejections}. Reworks after approval: ${r.quality.reworks}.`,
    r.quality.afterStepFailures ? `- Steps after a stage that failed and were retried (commit, push, pull request, publishing): ${r.quality.afterStepFailures}.` : null,
    `- Acceptance criteria covered by passing tests: ${r.quality.criteriaCovered} of ${r.quality.criteria}.`,
    "",
    "## Sources",
    "",
    `Run ${r.runId}: run state, the hash-chained audit log (.agenticrig/runs/${r.issueKey}/audit.jsonl) and git history. The figures are also kept in .agenticrig/runs/${r.issueKey}/delivery-report.json.`,
  ];
  return L.filter((l): l is string => l !== null).filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n");
}

/** Release records of every run in this repository, from the reports earlier releases saved, or their state. */
export function repoReleases(repo: string): ReleaseRecord[] {
  const dir = join(repo, ".agenticrig", "runs");
  if (!existsSync(dir)) return [];
  const out: ReleaseRecord[] = [];
  for (const key of readdirSync(dir)) {
    const rep = join(dir, key, "delivery-report.json");
    if (existsSync(rep)) {
      try { out.push((JSON.parse(readFileSync(rep, "utf8")) as DeliveryReport).record); continue; } catch { /* fall through */ }
    }
    const st = join(dir, key, "state.json");
    if (!existsSync(st)) continue;
    try {
      const s = JSON.parse(readFileSync(st, "utf8")) as RunState;
      if (s.gates.release?.status === "approved" && s.gates.release.at) out.push({ issueKey: s.issueKey, runId: s.runId, releasedAt: s.gates.release.at, costUsd: s.costUsd });
    } catch { /* skip unreadable state */ }
  }
  return out;
}

export function readAudit(path: string): AuditRecordLite[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as AuditRecordLite);
}

export function saveReport(dir: string, r: DeliveryReport, md: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "delivery-report.json"), JSON.stringify(r, null, 2));
  writeFileSync(join(dir, "delivery-report.md"), md + "\n");
}

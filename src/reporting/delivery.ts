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
  cfg: ReportingConfig;
  now: string;
}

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

  return {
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

export function fmtDuration(h: number | undefined): string {
  if (h === undefined || Number.isNaN(h)) return "n/a";
  if (h < 1) return `${Math.round(h * 60)} min`;
  if (h < 48) return `${h.toFixed(1)} h`;
  return `${(h / 24).toFixed(1)} days`;
}
const usd = (n: number | undefined) => (n === undefined ? "n/a" : `$${n.toFixed(2)}`);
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

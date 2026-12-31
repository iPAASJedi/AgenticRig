import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { harnessDir, loadState, runDir } from "../orchestrator/state.js";
import { loadPlan, planDir, planDocs } from "../planning/state.js";
import { recordedMode, type RunMode } from "../orchestrator/mode.js";
import { openQuestions, type GateAnswer, type GateQuestion } from "../gates/answers.js";

/**
 * Recordings for the web console's replay: what a plan or a delivery run did, rebuilt from the
 * run's own evidence (state.json, the hash-chained audit log and the documents the run rendered).
 *
 * Nothing here is invented. Tool inputs are reduced to a path, pattern, command or skill name, so
 * file contents never reach the page (the audit log already stores only their length).
 */

export type Lane = "plan" | "delivery";

export interface RecEvent {
  seq: number;
  at: string;
  /** start | screen | attempt | tool | deny | sensors | gate | rework | after-failed | jira | confluence | trace | docs | publish | report | agent | other */
  k: string;
  stage?: string;
  attempt?: number;
  tool?: string;
  target?: string;
  reason?: string;
  gate?: string;
  status?: string;
  by?: string;
  comment?: string;
  results?: { name: string; ok: boolean }[];
  /** Short description for the activity feed. */
  text?: string;
  hash?: string;
}

export interface RecStage {
  status: string;
  attempts: number;
  costUsd: number;
  summary?: string;
  skillsUsed?: string[];
  sensors?: { name: string; ok: boolean; details?: string }[];
  denials?: number;
}

export interface Recording {
  id: string;
  key: string;
  lane: Lane;
  /** recorded: a real run of real agents. dry-run: the harness's offline agent. scripted: agent output written for a demo. */
  source: "recorded" | "dry-run" | "scripted";
  /** The mode the plan or run started in; the console continues in it. */
  mode?: RunMode;
  /** Open questions the agents raised (stable ids), and the answers people gave at gates. */
  questions?: GateQuestion[];
  answers?: GateAnswer[];
  note?: string;
  title?: string;
  tier: string;
  tierReasons: string[];
  requestedBy?: string;
  startedAt?: string;
  updatedAt?: string;
  status: string;
  costUsd: number;
  stages: Record<string, RecStage>;
  gates: Record<string, { status: string; by?: string; at?: string; comment?: string }>;
  /** Stage id -> documents (repo-relative path -> markdown or csv). */
  docs: Record<string, Record<string, string>>;
  /** Extra facts shown in the evidence panel. */
  facts: Record<string, string | number | string[]>;
  /** Check messages for failed attempts, when the recording carries them (stage -> attempt -> problems). */
  problems?: Record<string, Record<string, string[]>>;
  events: RecEvent[];
}

const MAX_DOC = 80_000;
const KEY = /^[A-Z][A-Z0-9_]+-\d+$/;
export const isIssueKey = (k: unknown): k is string => typeof k === "string" && KEY.test(k);

function readDoc(repo: string, rel: string): string | undefined {
  const p = join(repo, rel);
  if (!existsSync(p) || !statSync(p).isFile()) return undefined;
  const t = readFileSync(p, "utf8");
  return t.length > MAX_DOC ? `${t.slice(0, MAX_DOC)}\n\n[truncated for the console at ${MAX_DOC} characters]` : t;
}

/** A tool call reduced to what it touched: never file contents, edit strings or prompts. */
export function toolTarget(tool: string, input: unknown): string {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  if (tool === "Bash") return s(i.command).replace(/\s+/g, " ").slice(0, 120);
  if (tool === "Skill") return s(i.skill);
  const path = s(i.file_path) || s(i.path) || s(i.notebook_path);
  const pattern = s(i.pattern) || s(i.glob);
  return [pattern, path].filter(Boolean).join(" in ").slice(0, 160) || (tool.startsWith("mcp__") ? tool.split("__").slice(-1)[0] : "");
}

/** Repo-relative paths, and no home directory names, in what the page shows. */
const stripRepo = (repo: string, s: string) => s.split(repo + "/").join("").split(repo).join(".").replace(/\/(?:Users|home)\/[^/\s"']+\//g, "~/");

export function normalizeEvents(lines: string[], repoNow: string): RecEvent[] {
  const out: RecEvent[] = [];
  // The run may have been recorded in another checkout (another machine): strip that root too.
  const recordedRoot = lines.map((l) => l.match(/"path":"([^"]+?)\/\.agenticrig\//)?.[1]).find(Boolean);
  const repo = recordedRoot && recordedRoot !== repoNow ? recordedRoot : repoNow;
  const strip = (s: string): string => stripRepo(repoNow, stripRepo(repo, s));
  const seenErrors = new Set<string>();
  for (const line of lines) {
    if (!line.trim()) continue;
    let e: Record<string, any>;
    try { e = JSON.parse(line); } catch { continue; }
    const base = { seq: Number(e.seq) || out.length + 1, at: String(e.at ?? ""), hash: typeof e.hash === "string" ? e.hash.slice(0, 12) : undefined };
    switch (e.type) {
      case "run.start": case "plan.start":
        out.push({ ...base, k: "start", status: e.tier, text: `Run started; risk tier ${e.tier}${e.dryRun ? " (dry run)" : ""}`, reason: (e.tierReasons ?? []).join("; ") }); break;
      case "input.screened":
        out.push({ ...base, k: "screen", text: `Input screened: ${e.sources ?? 0} source(s), ${e.hits ?? 0} finding(s), ${e.signals ?? 0} injection signal(s)` }); break;
      case "stage.attempt":
        out.push({ ...base, k: "attempt", stage: e.stage, attempt: e.attempt, text: `${e.stage}: attempt ${e.attempt}` }); break;
      case "tool.pre":
        if (e.tool === "StructuredOutput") break;
        out.push(e.allowed === false
          ? { ...base, k: "deny", stage: e.stage, tool: e.tool, target: strip(toolTarget(e.tool, e.input)), reason: strip(String(e.reason ?? "")).slice(0, 240), text: `Guard blocked ${e.tool}` }
          : { ...base, k: "tool", stage: e.stage, tool: e.tool, target: strip(toolTarget(e.tool, e.input)) });
        break;
      case "stage.sensors": {
        const results = (e.results ?? []).map((r: any) => ({ name: String(r.name), ok: !!r.ok }));
        const failed = results.filter((r: { ok: boolean }) => !r.ok).map((r: { name: string }) => r.name);
        out.push({ ...base, k: "sensors", stage: e.stage, attempt: e.attempt, results, text: failed.length ? `${e.stage}: ${failed.join(", ")} failed; feedback goes back to the agent` : `${e.stage}: all ${results.length} checks passed` });
        break;
      }
      case "gate":
        out.push({ ...base, k: "gate", gate: e.gate, status: e.status, by: e.by, comment: e.comment, text: e.status === "pending" ? `Gate ${e.gate}: waiting for a person` : `Gate ${e.gate}: ${e.status}${e.by ? ` by ${e.by}` : ""}` }); break;
      case "kill.set":
        out.push({ ...base, k: "kill", by: e.by, text: `Kill switch set by ${e.by}` }); break;
      case "kill.cleared":
        out.push({ ...base, k: "kill", status: "cleared", by: e.by, text: `Kill switch cleared by ${e.by}${e.reason ? `: ${e.reason}` : ""}` }); break;
      case "plan.killed": case "run.killed":
        out.push({ ...base, k: "kill", stage: e.stage, status: "stopped", text: e.during ? `Stopped: ${e.stage} attempt ${e.attempt} aborted by the kill switch` : `Stopped by the kill switch${e.stage ? ` before ${e.stage}` : ""}` }); break;
      case "gate.answers":
        out.push({ ...base, k: "answers", gate: e.gate, by: e.by, text: `Gate ${e.gate}: ${(e.answered ?? []).length} open question(s) answered by ${e.by}` }); break;
      case "gate.answers-refused":
        out.push({ ...base, k: "deny", gate: e.gate, by: e.by, tool: "answers", target: e.gate, reason: `Answers refused by the input guardrail: ${e.hits}`, text: `Gate ${e.gate}: answers refused by the input guardrail` }); break;
      case "run.rework":
        out.push({ ...base, k: "rework", stage: e.from, by: e.by, reason: String(e.reason ?? ""), text: `Rework from ${e.from} requested by ${e.by}` }); break;
      case "stage.after-failed": {
        const err = String(e.error ?? "").split(". ")[0].replace(/\{.*$/, "").trim();
        if (seenErrors.has(err)) break;
        seenErrors.add(err);
        out.push({ ...base, k: "after-failed", stage: e.stage, reason: strip(err).slice(0, 200), text: `After ${e.stage}: ${err.slice(0, 120)}. Progress saved; retried on the next run` });
        break;
      }
      case "jira.validation-comment":
        out.push({ ...base, k: "jira", stage: e.stage, text: `Jira: ${e.stage} validation report posted (${e.outcome ?? "done"})` }); break;
      case "confluence.published": case "confluence.previewed":
        out.push({ ...base, k: "confluence", text: `Confluence: ${e.kind ?? "page"} page ${e.type === "confluence.previewed" ? "previewed" : `published${e.version ? ` (v${e.version})` : ""}`}`, target: e.url ?? e.title }); break;
      case "evidence.traceability":
        out.push({ ...base, k: "trace", text: `Traceability matrix written; ${(e.uncovered ?? []).length} criteria uncovered` }); break;
      case "plan.rendered":
        out.push({ ...base, k: "docs", stage: e.stage, text: `Rendered ${(e.docs ?? []).join(", ")}` }); break;
      case "plan.previewed": case "plan.published": case "plan.publish.start":
        out.push({ ...base, k: "publish", text: e.type === "plan.previewed" ? "Backlog approved; Jira payloads previewed (not written in a dry run)" : e.type === "plan.published" ? `Published ${Object.keys(e.stories ?? {}).length} stories to Jira` : `Publishing to Jira project ${e.project}` }); break;
      case "report.delivery":
        out.push({ ...base, k: "report", text: `Delivery report written: $${Number(e.totalUsd ?? 0).toFixed(2)} model cost, ${Number(e.elapsedHours ?? 0).toFixed(1)} h elapsed` }); break;
      case "scripted.agent": case "dry-run.agent":
        out.push({ ...base, k: "agent", stage: e.stage, attempt: e.attempt, text: `${e.stage}: ${e.type === "scripted.agent" ? "scripted" : "dry-run"} agent answered` }); break;
      case "tool.post": case "memory.write": case "memory.read":
        break;
      default:
        out.push({ ...base, k: "other", text: String(e.type ?? "event") });
    }
  }
  return out;
}

function stages(raw: Record<string, any> | undefined, repo: string): Record<string, RecStage> {
  const out: Record<string, RecStage> = {};
  for (const [id, st] of Object.entries(raw ?? {})) {
    out[id] = {
      status: st.status, attempts: st.attempts ?? 0, costUsd: st.costUsd ?? 0, summary: typeof st.summary === "string" ? stripRepo(repo, st.summary).slice(0, 4000) : undefined,
      skillsUsed: st.skillsUsed, sensors: (st.sensors ?? []).map((x: any) => ({ name: x.name, ok: !!x.ok, details: x.details ? stripRepo(repo, String(x.details)).slice(0, 1500) : undefined })), denials: st.denials?.length ?? 0,
    };
  }
  return out;
}

const readLines = (p: string) => (existsSync(p) ? readFileSync(p, "utf8").split("\n") : []);

export function deliveryRecording(repo: string, key: string): Recording | null {
  const s = loadState(repo, key);
  if (!s) return null;
  const dir = runDir(repo, key);
  const doc = (rel: string) => readDoc(repo, rel);
  const pick = (rels: string[]) => Object.fromEntries(rels.map((r) => [r, doc(r)]).filter(([, v]) => v !== undefined)) as Record<string, string>;
  const adrDir = join(repo, "docs", "adr");
  const adrs = existsSync(adrDir) ? readdirSync(adrDir).filter((f) => f.endsWith(".md")).sort().map((f) => `docs/adr/${f}`) : [];
  const reportRel = `.agenticrig/runs/${key}/delivery-report.md`;
  const traceRel = `.agenticrig/runs/${key}/traceability.csv`;
  const mode = recordedMode(s, join(dir, "audit.jsonl"));
  return {
    id: `${key}:delivery`, key, lane: "delivery", source: mode === "dry-run" ? "dry-run" : "recorded", mode,
    tier: s.tier, tierReasons: s.tierReasons, requestedBy: s.requestedBy, startedAt: s.startedAt, updatedAt: s.updatedAt, status: s.status, costUsd: s.costUsd,
    stages: stages(s.stages, repo), gates: (s.gates ?? {}) as Recording["gates"],
    questions: openQuestions((s.questions ?? []).map((q) => (q.startsWith("Design: ") ? { text: q.slice(8), source: "design" } : { text: q, source: "intake" }))), answers: s.answers ?? [],
    docs: {
      intake: pick([`specs/${key}.md`]),
      discovery: pick([`docs/agenticrig/${key}/discovery.md`]),
      design: pick([`docs/agenticrig/${key}/design.md`, ...adrs]),
      review: pick([traceRel]),
      release: pick([`docs/agenticrig/${key}/release-notes.md`, reportRel]),
    },
    facts: {
      branch: s.branch, filePlan: s.filePlan ?? [], criteria: s.criteria?.length ?? 0, questions: s.questions?.length ?? 0,
      ...(s.commit ? { commit: s.commit.slice(0, 12) } : {}), ...(s.pullRequestUrl ? { pullRequest: s.pullRequestUrl } : {}),
    },
    events: normalizeEvents(readLines(join(dir, "audit.jsonl")), repo),
  };
}

export function planRecording(repo: string, key: string): Recording | null {
  const p = loadPlan(repo, key);
  if (!p) return null;
  const dir = planDir(repo, key);
  const lines = readLines(join(dir, "audit.jsonl"));
  const scripted = lines.some((l) => /"type":"scripted\.agent"/.test(l));
  const d = planDocs(key);
  const doc = (rel: string) => readDoc(repo, rel);
  const one = (rel: string) => { const t = doc(rel); return t === undefined ? {} : { [rel]: t }; };
  return {
    id: `${key}:plan`, key, lane: "plan", source: scripted ? "scripted" : recordedMode(p, join(dir, "audit.jsonl")) === "dry-run" ? "dry-run" : "recorded", mode: recordedMode(p, join(dir, "audit.jsonl")),
    title: p.outputs.epic?.title, tier: p.tier, tierReasons: p.tierReasons, requestedBy: p.requestedBy, startedAt: p.startedAt, updatedAt: p.updatedAt, status: p.status, costUsd: p.costUsd,
    stages: stages(p.stages, repo), gates: (p.gates ?? {}) as Recording["gates"],
    questions: openQuestions((p.outputs.requirements?.questions ?? []).map((text) => ({ text, source: "requirements" }))), answers: p.answers ?? [],
    docs: { requirements: one(d.requirements), epic: one(d.epic), stories: { ...one(d.stories), ...one(`.agenticrig/plans/${key}/requirements-trace.csv`) } },
    facts: {
      requirements: p.outputs.requirements?.requirements.length ?? 0, stories: p.outputs.stories?.stories.length ?? 0,
      points: (p.outputs.stories?.stories ?? []).reduce((a, s) => a + s.estimate, 0), published: Object.values(p.published.stories),
    },
    events: normalizeEvents(lines, repo),
  };
}

/** Saved recordings (.agenticrig/recordings/*.json), e.g. a plan recorded elsewhere for a demo. */
function savedRecordings(repo: string): Recording[] {
  const dir = join(harnessDir(repo), "recordings");
  if (!existsSync(dir)) return [];
  const out: Recording[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
    try {
      const r = JSON.parse(readFileSync(join(dir, f), "utf8")) as Recording;
      if (isIssueKey(r.key) && (r.lane === "plan" || r.lane === "delivery") && Array.isArray(r.events)) out.push(r);
    } catch { /* skip unreadable files */ }
  }
  return out;
}

/** Every recording available in the repository: live state wins over a saved copy of the same run. */
export function listRecordings(repo: string): Recording[] {
  const found = new Map<string, Recording>();
  for (const r of savedRecordings(repo)) found.set(r.id, r);
  for (const sub of ["runs", "plans"] as const) {
    const dir = join(harnessDir(repo), sub);
    if (!existsSync(dir)) continue;
    for (const key of readdirSync(dir).filter(isIssueKey)) {
      const r = sub === "runs" ? deliveryRecording(repo, key) : planRecording(repo, key);
      if (r) found.set(r.id, r);
    }
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Summary row for the picker (no events or documents). */
export const recordingSummary = (r: Recording) => ({ id: r.id, key: r.key, lane: r.lane, source: r.source, mode: r.mode, note: r.note, status: r.status, tier: r.tier, startedAt: r.startedAt, events: r.events.length });

export const recordingFileName = (r: Recording) => `${basename(r.key)}.${r.lane}.json`;

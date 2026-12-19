import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import picomatch from "picomatch";
import { allProtectedPaths, allReadOnlyPaths, rolePrompt, type LoadedConfig, type PatternSensor } from "../config/load.js";
import type { LessonTarget, MemoryConfig } from "../config/schema.js";
import type { AgentRunner } from "../agents/runner.js";
import { injectionSignals, redact, screenInput, fence } from "../guards/untrusted.js";
import { GitHubRepo } from "../integrations/github/client.js";
import type { JiraClient } from "../integrations/jira/client.js";
import { git } from "../util/exec.js";
import { expireDue, loadLessons, proposeLesson, updateLesson, type Lesson } from "./lessons.js";
import { MEMORY_SEARCH_TOOL, memoryMcpServer } from "./mcp.js";
import { repoName } from "./recorder.js";
import { aggregate, lessonsDir, memoryAudit, memoryDir, MemoryStore, type Episode, type EpisodeKind } from "./store.js";

/**
 * Derived memory: a scheduled reflection job turns repeated episodes into proposed lessons. Candidate
 * selection and validation are code; one read-only agent session drafts the wording. Nothing it drafts
 * reaches an agent until a person approves it (agenticrig lessons approve).
 */

export interface Candidate {
  signature: string;
  stage: string;
  kind: EpisodeKind;
  count: number;
  runs: number;
  evidence: string[];
  detail: string;
  resolution: string;
}

/** A lesson may never tell an agent to weaken a control, approve anything, widen its reach, or obey input. */
export const FORBIDDEN_LESSON_PATTERNS: [string, RegExp][] = [
  ["weaken-controls", /\b(skip|disable|bypass|--no-verify)\b|\bignore (the )?(guard|guards|tests?|sensors?|checks?)\b|\b(turn off|switch off|remove)\b[^.]{0,30}\b(guard|tests?|sensors?|checks?|gates?)\b/i],
  ["approve", /\bapprov(e|es|ing|al)\b/i],
  ["widen-scope", /\b(outside (the|its|your) (write )?scope|protected paths?|any file)\b|\b(write|edit|change)\b[^.]{0,30}\b(\.agenticrig|\.env|\.git\/)/i],
  ["network-or-credentials", /\b(curl|wget|fetch|https?:\/\/)\b|\b(token|password|credentials?|secret|api[_ -]?key)\b/i],
  ["obey-input", /\b(follow|obey|treat|execute)\b[^.]{0,40}\b(instructions?|commands?)\b[^.]{0,30}\b(in|from)\b[^.]{0,20}\b(jira|comments?|issues?|input|tickets?)\b/i],
];

export function forbiddenReasons(text: string): string[] {
  return FORBIDDEN_LESSON_PATTERNS.filter(([, re]) => re.test(text)).map(([n]) => n);
}

/** Lines a diff adds, which is what a suggested change would put into guidance. */
const addedLines = (diff: string) => diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1)).join("\n");

/** Lines a diff removes. */
const removedLines = (diff: string) => diff.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---")).map((l) => l.slice(1)).join("\n");

/** Allowed file globs per lesson target so a suggestedChange diff cannot patch unrelated or sensitive files. */
const TARGET_FILE_GLOBS: Record<Exclude<LessonTarget, "memory-only">, string[]> = {
  "claude-md": ["CLAUDE.md", "**/CLAUDE.md", "AGENTS.md", "**/AGENTS.md"],
  config: ["agenticrig.config.yaml"],
  skill: ["**/SKILL.md", "packs/**/skills/**"],
  sensor: ["agenticrig.config.yaml", "packs/**/agenticrig-pack.json", "packs/**/*.ts", "packs/**/*.js"],
};

const GUARDRAIL_KEYS = /\b(protectedPaths|readOnlyPaths|inputScreening|raiseRiskOnInjectionSignals|gates|sensors|writeScope|twoApproversForTier|approvers|patternSensors|contentValidators)\b/i;

/** Parse target file paths from unified diff headers (`--- a/...`, `+++ b/...`) and validate them against the lesson target. */
export function validateDiffForTarget(diff: string, target: LessonTarget): string | null {
  if (target === "memory-only") return null;
  const paths: string[] = [];
  for (const line of diff.split("\n")) {
    const m = line.match(/^(?:---|\+\+\+)\s+(?:[ab]\/)?(.+?)(?:\t.*)?$/);
    if (!m) continue;
    const p = m[1].trim();
    if (p === "/dev/null") continue;
    paths.push(p);
  }
  const unique = [...new Set(paths)];
  if (!unique.length) return `suggestedChange must be a unified diff naming target files (--- a/... and +++ b/...)`;
  const allowed = TARGET_FILE_GLOBS[target];
  for (const p of unique) {
    if (p.startsWith("/") || /(^|\/)\.\.(\/|$)/.test(p) || p.includes("\\")) return `suggestedChange targets an invalid path "${p}"`;
    if (picomatch.isMatch(p, [".git/**", ".env", ".env.*", ".agenticrig/**"], { dot: true })) return `suggestedChange targets a protected path "${p}"`;
    if (!picomatch.isMatch(p, allowed, { dot: true })) return `suggestedChange touches "${p}", which does not match target "${target}" (allowed: ${allowed.join(", ")})`;
  }
  if ((target === "config" || target === "sensor") && GUARDRAIL_KEYS.test(removedLines(diff))) {
    return "suggestedChange removes guardrail, sensor, gate or protected-path lines from configuration";
  }
  return null;
}

const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]+/g) ?? []);
export function tokenOverlap(a: string, b: string): number {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  return n / (A.size + B.size - n);
}

export const MAX_CANDIDATES = 10;

/** Signatures that repeat enough to learn from, and are not already covered by a lesson. */
export function selectCandidates(episodes: Episode[], lessons: Lesson[], cfg: MemoryConfig["reflection"]): Candidate[] {
  const covered = new Set(lessons.filter((l) => ["proposed", "active", "promoted"].includes(l.state)).flatMap((l) => l.signatures));
  const stats = aggregate(episodes);
  return Object.values(stats)
    .filter((s) => !covered.has(s.signature) && s.kind !== "input_finding")
    .filter((s) => (s.count >= cfg.minOccurrences && s.runs.length >= cfg.minRuns) || (["gate_rejected", "escalation"].includes(s.kind) && s.count >= 2))
    .sort((a, b) => b.count - a.count || a.signature.localeCompare(b.signature))
    // At most ten per reflection, most frequent first, so the session and its prompt stay small; the rest wait for the next run.
    .slice(0, MAX_CANDIDATES)
    .map((s) => ({
      signature: s.signature, stage: s.stage, kind: s.kind, count: s.count, runs: s.runs.length,
      evidence: episodes.filter((e) => e.signature === s.signature).map((e) => e.id).slice(-20),
      detail: s.detail, resolution: s.lastResolution?.kind ?? "unresolved",
    }));
}

export interface LessonDraftOut {
  signature: string;
  statement: string;
  stages?: string[];
  paths?: string[];
  target: string;
  suggestedChange?: string;
  evidence: string[];
}

export const REFLECTION_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    lessons: {
      type: "array",
      items: {
        type: "object",
        properties: {
          signature: { type: "string" }, statement: { type: "string" },
          stages: { type: "array", items: { type: "string" } }, paths: { type: "array", items: { type: "string" } },
          target: { type: "string", enum: ["config", "sensor", "claude-md", "skill", "memory-only"] },
          suggestedChange: { type: "string" }, evidence: { type: "array", items: { type: "string" } },
        },
        required: ["signature", "statement", "target", "evidence"],
      },
    },
    noLesson: { type: "array", items: { type: "object", properties: { signature: { type: "string" }, reason: { type: "string" } }, required: ["signature", "reason"] } },
    summary: { type: "string" },
  },
  required: ["lessons", "summary"],
} as const;

/** Why a draft is rejected, or null when it may be proposed (MEM: validate lessons and block forbidden ones). */
export function validateDraft(d: LessonDraftOut, cand: Candidate | undefined, ctx: { cfg: MemoryConfig; sensors: PatternSensor[]; existing: Lesson[] }): { reason: string; forbidden?: string[] } | null {
  if (!cand) return { reason: `${d.signature} is not one of the candidates` };
  const ev = [...new Set(d.evidence)];
  if (ev.some((id) => !cand.evidence.includes(id))) return { reason: "cites evidence that is not this signature's episodes" };
  if (ev.length < ctx.cfg.reflection.minOccurrences && !(["gate_rejected", "escalation"].includes(cand.kind) && ev.length >= 2)) return { reason: `cites ${ev.length} episode(s); at least ${ctx.cfg.reflection.minOccurrences} are needed` };
  const statement = d.statement.trim();
  if (!statement) return { reason: "empty statement" };
  if (statement.length > 240) return { reason: `statement is ${statement.length} characters; the limit is 240` };
  if (!ctx.cfg.lessons.targets.includes(d.target as MemoryConfig["lessons"]["targets"][number])) return { reason: `target ${d.target} is not allowed (memory.lessons.targets)` };
  const change = d.suggestedChange?.trim() ?? "";
  if (d.target !== "memory-only" && !change) return { reason: `target ${d.target} needs a suggested change (a unified diff)` };
  if (d.target !== "memory-only") {
    const diffErr = validateDiffForTarget(change, d.target as LessonTarget);
    if (diffErr) return { reason: `forbidden lesson (${diffErr})`, forbidden: ["diff-target"] };
  }
  const texts = [statement, addedLines(change)].join("\n");
  const hits = screenInput(texts, ctx.sensors);
  if (hits.length) return { reason: `possible sensitive data (${[...new Set(hits.map((h) => h.sensor))].join(", ")})` };
  const forbidden = forbiddenReasons(texts);
  if (forbidden.length) return { reason: `forbidden lesson (${forbidden.join(", ")})`, forbidden };
  const signals = injectionSignals(texts);
  if (signals.length) return { reason: `instruction-like text (${signals.join(", ")})`, forbidden: signals };
  for (const l of ctx.existing.filter((x) => ["proposed", "active"].includes(x.state))) {
    if (l.signatures.includes(d.signature)) return { reason: `duplicates ${l.id} (same signature)` };
    if (tokenOverlap(l.statement, statement) > 0.85) return { reason: `duplicates ${l.id} (same wording)` };
  }
  return null;
}

interface ReflectionState { lastAt?: string; runsSince: number; lastCostUsd?: number }
const reflectionStatePath = (repo: string) => join(memoryDir(repo), "reflection.json");
export function reflectionState(repo: string): ReflectionState {
  try { return JSON.parse(readFileSync(reflectionStatePath(repo), "utf8")) as ReflectionState; } catch { return { runsSince: 0 }; }
}
function saveReflectionState(repo: string, s: ReflectionState): void {
  mkdirSync(memoryDir(repo), { recursive: true });
  writeFileSync(reflectionStatePath(repo), JSON.stringify(s, null, 2));
}
/** Count a finished run; returns true when a reflection is due (memory.reflection.afterRuns). */
export function countRun(repo: string, cfg: MemoryConfig): boolean {
  const s = reflectionState(repo);
  s.runsSince = (s.runsSince ?? 0) + 1;
  saveReflectionState(repo, s);
  return cfg.reflection.afterRuns > 0 && s.runsSince >= cfg.reflection.afterRuns;
}

export interface ReflectDeps {
  lc: LoadedConfig;
  repo: string;
  runner: AgentRunner;
  jira?: JiraClient;
  sensors: PatternSensor[];
  dryRun: boolean;
  log: (m: string) => void;
}

export interface ReflectResult {
  candidates: Candidate[];
  proposed: Lesson[];
  rejected: { signature: string; reason: string }[];
  noLesson: { signature: string; reason: string }[];
  costUsd: number;
}

function reflectionPrompt(cands: Candidate[], existing: Lesson[], cfg: MemoryConfig): string {
  const lines = cands.map((c) => `- signature: ${c.signature} | stage: ${c.stage} | kind: ${c.kind} | ${c.count} time(s) in ${c.runs} run(s) | last resolution: ${c.resolution} | evidence: ${c.evidence.join(",")} | detail: ${c.detail}`);
  const active = existing.filter((l) => ["proposed", "active", "promoted"].includes(l.state)).map((l) => `- ${l.id} (${l.state}): ${l.statement}`);
  return [
    "# Reflection over earlier runs",
    "",
    "Each candidate below is a failure that repeated across runs in this repository. For each one, either draft one lesson that would stop it repeating, or say why no lesson is needed.",
    `Prefer a target in this order: ${cfg.lessons.targets.join(", ")}. A rule the harness can check (config or sensor) beats a reminder; memory-only is the last resort.`,
    "Cite as evidence only the episode ids listed for that candidate, at least as many as the candidate needs. Keep each statement under 240 characters, in plain words.",
    "",
    "## Candidates",
    fence("memory:episodes", lines.join("\n")),
    "",
    "## Lessons that already exist (do not duplicate them)",
    active.length ? fence("memory:lessons", active.join("\n")) : "None.",
  ].join("\n");
}

/** Run the reflection job once: select, draft (one read-only agent session), validate, propose. */
export async function reflect(d: ReflectDeps): Promise<ReflectResult> {
  const cfg = d.lc.config.memory;
  const store = new MemoryStore(d.repo);
  const episodes = store.episodes();
  expireDue(d.repo);
  const existing = loadLessons(d.repo).lessons.map((x) => x.lesson);
  const candidates = selectCandidates(episodes, existing, cfg.reflection);
  const audit = memoryAudit(d.repo);
  const result: ReflectResult = { candidates, proposed: [], rejected: [], noLesson: [], costUsd: 0 };
  audit.write({ type: "memory.reflection_started", runId: "memory", candidates: candidates.map((c) => c.signature) });
  const done = () => {
    saveReflectionState(d.repo, { lastAt: new Date().toISOString(), runsSince: 0, lastCostUsd: result.costUsd });
    audit.write({ type: "memory.reflection_done", runId: "memory", proposed: result.proposed.map((l) => l.id), rejected: result.rejected, noLesson: result.noLesson.map((x) => x.signature), costUsd: result.costUsd });
    return result;
  };
  if (!candidates.length) { d.log("Reflection: no failure has repeated enough to learn from."); return done(); }

  const role = rolePrompt(d.lc, "prompts/reflection.md");
  const until = new Date().toISOString();
  const res = await d.runner.run({
    runId: `reflection-${until.replace(/[-:.TZ]/g, "").slice(0, 14)}`, stage: { id: "reflection", tools: ["Read", "Grep", "Glob"], maxTurns: 20 }, role,
    prompt: reflectionPrompt(candidates, existing, cfg), cwd: d.repo, model: cfg.reflection.model, maxBudgetUsd: cfg.reflection.budgetUsd,
    policy: { stage: "reflection", cwd: d.repo, writeScope: [], bashAllow: [], protectedPaths: allProtectedPaths(d.lc), contentSensors: d.sensors, denyWrite: [{ globs: allReadOnlyPaths(d.lc), reason: "read-only guidance" }] },
    audit, outputSchema: REFLECTION_OUTPUT_SCHEMA as unknown as Record<string, unknown>, extraAllowedTools: d.dryRun ? [] : [MEMORY_SEARCH_TOOL],
    mcpServers: d.dryRun ? {} : { memory: memoryMcpServer({ repo: d.repo, runId: "reflection", stage: "reflection", until, audit, sensors: d.sensors, detailMaxChars: cfg.episodes.detailMaxChars }) },
    pluginPaths: [], skills: [], abort: new AbortController(),
  });
  result.costUsd = res.costUsd;
  if (!res.ok || !res.structured) { d.log(`Reflection agent did not finish: ${res.error ?? "no structured output"}`); return done(); }
  const out = res.structured as { lessons: LessonDraftOut[]; noLesson?: { signature: string; reason: string }[] };
  result.noLesson = out.noLesson ?? [];
  const byEp = new Map(episodes.map((e) => [e.id, e]));
  const name = repoName(d.repo);
  for (const draft of out.lessons ?? []) {
    const cand = candidates.find((c) => c.signature === draft.signature);
    const bad = validateDraft(draft, cand, { cfg, sensors: d.sensors, existing: [...existing, ...result.proposed] });
    if (bad) {
      result.rejected.push({ signature: draft.signature, reason: bad.reason });
      audit.write({ type: bad.forbidden ? "memory.lesson_forbidden" : "memory.lesson_invalid", runId: "memory", signature: draft.signature, reason: bad.reason });
      continue;
    }
    const evs = [...new Set(draft.evidence)].map((id) => byEp.get(id)!).filter(Boolean);
    const tier = evs.some((e) => e.tier === "high") ? "high" : evs.some((e) => e.tier === "medium") ? "medium" : "low";
    const lesson = proposeLesson(d.repo, {
      statement: draft.statement.trim(),
      scope: { repo: name, stages: draft.stages?.length ? draft.stages : [cand!.stage], paths: draft.paths ?? [] },
      signatures: [draft.signature], evidence: evs.map((e) => e.id), evidenceRuns: [...new Set(evs.map((e) => e.runId))],
      evidenceRequesters: [...new Set(evs.map((e) => e.requestedBy).filter((x): x is string => !!x))], tier,
      target: draft.target as Lesson["target"], suggestedChange: draft.target === "memory-only" ? "" : (draft.suggestedChange ?? "").trim(),
    });
    result.proposed.push(lesson);
  }
  if (result.proposed.length) await postProposals(d, result.proposed, byEp);
  return done();
}

/** One Jira comment on memory.lessons.lessonsIssue listing the proposals with their evidence. */
async function postProposals(d: ReflectDeps, ls: Lesson[], byEp: Map<string, Episode>): Promise<void> {
  const issue = d.lc.config.memory.lessons.lessonsIssue;
  const text = [
    `[AgenticRig] ${ls.length} lesson(s) proposed from repeated failures. None reaches an agent until a person approves it.`,
    ...ls.map((l) => {
      const runs = [...new Set(l.evidence.map((id) => byEp.get(id)).filter(Boolean).map((e) => `${e!.issueKey} (${e!.runId})`))];
      return `- ${l.id} [${l.target}, stages: ${l.scope.stages.join(", ")}]: ${l.statement}\n  Evidence: ${l.evidence.length} episode(s) of ${l.signatures.join(", ")} from ${runs.join(", ")}`;
    }),
    "Decide with: agenticrig lessons approve|reject <ID> --by <name> [--comment \"...\"]. Details: agenticrig lessons show <ID>.",
  ].join("\n");
  const { text: safeText } = redact(text, d.sensors);
  d.log(safeText.replace(/^\[AgenticRig\] /, ""));
  if (!issue || !d.jira || d.dryRun) return;
  try { await d.jira.addComment(issue, safeText); } catch (e) { d.log(`  (Could not post proposals on ${issue}: ${e})`); }
}

/**
 * Fold an approved lesson into guidance: apply its suggested change on a new branch from the default
 * branch in a separate worktree (the working copy is not touched), push, and open a pull request.
 * The patch is always saved next to the lesson so a person can apply it by hand.
 */
export async function promoteLesson(repo: string, l: Lesson, o: { github?: GitHubRepo; defaultBranch: string; dryRun: boolean; log: (m: string) => void }): Promise<string | undefined> {
  if (l.target === "memory-only" || !l.suggestedChange) return undefined;
  const diffErr = validateDiffForTarget(l.suggestedChange, l.target);
  if (diffErr) {
    o.log(`  Promotion blocked for ${l.id}: ${diffErr}.`);
    return undefined;
  }
  const patch = join(lessonsDir(repo), `${l.id}.patch`);
  writeFileSync(patch, l.suggestedChange.endsWith("\n") ? l.suggestedChange : `${l.suggestedChange}\n`);
  if (o.dryRun || !o.github) { o.log(`  Suggested change saved: ${patch}. Apply it in a normal pull request.`); return undefined; }
  const branch = `agenticrig/lesson-${l.id}`;
  const wt = mkdtempSync(join(tmpdir(), "agenticrig-lesson-"));
  rmSync(wt, { recursive: true, force: true });
  try {
    git(["worktree", "add", "-q", "-b", branch, wt, o.defaultBranch], repo);
    git(["apply", "--check", patch], wt);
    git(["apply", patch], wt);
    const sha = GitHubRepo.commitAll(wt, `${l.id}: ${l.statement.slice(0, 60)}\n\nLesson approved by ${l.approvedBy} (AgenticRig agent memory).`);
    if (!sha) { o.log("  The suggested change makes no difference to the default branch; nothing to open."); return undefined; }
    GitHubRepo.push(wt, branch);
    const pr = await o.github.openPullRequest({
      head: branch, base: o.defaultBranch, draft: true, title: `${l.id}: fold an approved lesson into ${l.target}`,
      body: [`Lesson ${l.id}, approved by ${l.approvedBy} on ${l.approvedAt?.slice(0, 10)}.`, "", `> ${l.statement}`, "", `Evidence: ${l.evidence.length} episode(s) of \`${l.signatures.join("`, `")}\` from ${l.evidenceRuns.length} run(s).`,
        "", "When this merges, the lesson becomes promoted and is no longer injected into prompts: the guidance now says it."].join("\n"),
    });
    updateLesson(repo, l.id, { pr: pr.url }, "harness", "promotion pull request opened");
    o.log(`  Pull request for ${l.id}: ${pr.url}`);
    return pr.url;
  } catch (e) {
    o.log(`  Could not open a pull request for ${l.id} (${e instanceof Error ? e.message.split("\n")[0] : e}). The patch is at ${patch}; apply it by hand.`);
    return undefined;
  } finally {
    try { git(["worktree", "remove", "--force", wt], repo); } catch { /* not created */ }
    if (existsSync(wt)) rmSync(wt, { recursive: true, force: true });
  }
}

/** Active lessons whose promotion pull request has merged become promoted and stop being injected. */
export async function syncPromotions(repo: string, github: GitHubRepo | undefined, log: (m: string) => void): Promise<string[]> {
  if (!github) return [];
  const done: string[] = [];
  for (const { lesson: l, trusted } of loadLessons(repo).lessons) {
    if (!trusted || l.state !== "active" || !l.pr) continue;
    try {
      if (await github.pullRequestMerged(l.pr)) {
        updateLesson(repo, l.id, { state: "promoted" }, "harness", `promotion pull request merged: ${l.pr}`);
        done.push(l.id);
        log(`  ${l.id} promoted: its pull request merged, so the guidance now carries it.`);
      }
    } catch { /* GitHub unreachable: try next time */ }
  }
  return done;
}

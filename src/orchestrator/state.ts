import type { GateAnswer } from "../gates/answers.js";
import type { RunMode } from "./mode.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PageRef } from "../integrations/confluence/client.js";
import type { GateId, RiskTier, StageId } from "../config/schema.js";
import type { SensorResult } from "../sensors/runner.js";
import type { CriterionCoverage } from "../evidence/traceability.js";
import type { MemorySnapshot } from "../memory/retrieve.js";

export type StageStatus = "pending" | "passed" | "failed" | "skipped" | "stale";
export type RunStatus = "running" | "waiting-gate" | "changes-requested" | "escalated" | "budget-stopped" | "killed" | "done";

export interface StageState {
  status: StageStatus;
  attempts: number;
  costUsd: number;
  sessionId?: string;
  summary?: string;
  sensors?: SensorResult[];
  denials?: { tool: string; reason: string }[];
  /** Skills the agent loaded (across attempts). */
  skillsUsed?: string[];
  /** Hash of the stage's main artifact when it passed (used for change propagation). */
  artifactHash?: string;
  /** Reviewer comment when a gate after this stage was rejected; fed back on the next attempt. */
  feedback?: string;
}

export interface GateState {
  status: "pending" | "approved" | "rejected";
  by?: string;
  at?: string;
  comment?: string;
}

export interface RunState {
  runId: string;
  issueKey: string;
  /** Who started the run; may not approve its own high-risk gates. */
  requestedBy: string;
  /** Fixed at run start: a live run never resumes dry-run output, nor the other way round (start over instead). */
  mode?: RunMode;
  status: RunStatus;
  reason?: string;
  tier: RiskTier;
  tierReasons: string[];
  baseRef: string;
  branch: string;
  stages: Partial<Record<StageId, StageState>>;
  gates: Partial<Record<GateId, GateState>>;
  filePlan: string[];
  criteria: CriterionCoverage[];
  questions: string[];
  /** Open questions answered at gates: shown to later stages and recorded in Jira. */
  answers?: GateAnswer[];
  costUsd: number;
  commit?: string;
  pullRequestUrl?: string;
  /** Stages whose validation report is on the Jira issue. */
  validationPosted?: StageId[];
  /** A post-stage step (commit, push, pull request) that failed and is retried on the next run. */
  pendingAfter?: StageId;
  /** The last rework request (agenticrig rework): the stages after `from` run again with this reason. */
  rework?: { from: StageId; by: string; reason: string; at: string };
  /** Every rework request, with the run's cost when it was made (to report what rework cost). */
  reworks?: { from: StageId; by: string; reason: string; at: string; costBefore: number }[];
  /** The delivery report page, published at release approval. */
  deliveryReport?: { at: string; json: string; page?: PageRef };
  /** Agent memory this run recalls from: pinned at run start so every stage sees the same memory (agenticrig run --refresh-memory to re-pin). */
  memory?: { snapshot: MemorySnapshot; snapshots?: MemorySnapshot[] };
  /** Confluence pages the harness keeps for this story. */
  confluence?: { story?: PageRef; discovery?: PageRef; design?: PageRef; adrs?: Record<string, PageRef> };
  startedAt: string;
  updatedAt: string;
}

export const harnessDir = (repo: string) => join(repo, ".agenticrig");
export const runDir = (repo: string, key: string) => join(harnessDir(repo), "runs", key);

export function loadState(repo: string, key: string): RunState | null {
  const p = join(runDir(repo, key), "state.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as RunState) : null;
}

export function saveState(repo: string, s: RunState): void {
  const dir = runDir(repo, s.issueKey);
  mkdirSync(dir, { recursive: true });
  s.updatedAt = new Date().toISOString();
  writeFileSync(join(dir, "state.json"), JSON.stringify(s, null, 2));
}

/**
 * Kill switch: a KILL file for the whole repo (.agenticrig/KILL) or one plan or run
 * (.agenticrig/runs/<KEY>/KILL). It aborts a running agent within seconds (watchKill), and every
 * step with effects outside the harness checks it first: each stage attempt, each gate, Confluence
 * and Jira publishing, commit, push and pull request. Clear it with `agenticrig unkill`.
 */
export const killFiles = (repo: string, key?: string) => [join(harnessDir(repo), "KILL"), ...(key ? [join(runDir(repo, key), "KILL")] : [])];

export function killed(repo: string, key: string): boolean {
  return killFiles(repo, key).some((f) => existsSync(f));
}

/** Who set the kill switch and when (the file's text), or undefined when it is not set. */
export function killInfo(repo: string, key: string): string | undefined {
  for (const f of killFiles(repo, key)) {
    if (existsSync(f)) {
      try { return readFileSync(f, "utf8").trim() || "kill switch set"; } catch { return "kill switch set"; }
    }
  }
  return undefined;
}

/** The reason a killed plan or run reports. */
export const killReason = (repo: string, key: string) =>
  `Kill switch is set (${killInfo(repo, key) ?? "set"}). Nothing runs and no gate can be decided until it is cleared: agenticrig unkill ${key} --by <name>`;

/** Abort the given controller as soon as the kill switch is set. Returns a function that stops watching. */
export function watchKill(repo: string, key: string, controller: AbortController, intervalMs = 1000): () => void {
  const t = setInterval(() => {
    if (!controller.signal.aborted && killed(repo, key)) controller.abort(new Error("Kill switch set"));
  }, intervalMs);
  t.unref?.();
  return () => clearInterval(t);
}

/** Make sure run state never gets committed by accident. */
export function ensureHarnessDir(repo: string): void {
  mkdirSync(harnessDir(repo), { recursive: true });
  const gi = join(harnessDir(repo), ".gitignore");
  if (!existsSync(gi)) writeFileSync(gi, "*\n");
}

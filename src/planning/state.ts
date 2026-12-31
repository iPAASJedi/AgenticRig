import type { GateAnswer } from "../gates/answers.js";
import type { RunMode } from "../orchestrator/mode.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PlanStageId, RiskTier } from "../config/schema.js";
import type { Adf } from "../integrations/jira/client.js";
import { harnessDir } from "../orchestrator/state.js";
import type { GateState, StageState } from "../orchestrator/state.js";
import type { PlanOutputs } from "./types.js";
import type { PageRef } from "../integrations/confluence/client.js";
import type { MemorySnapshot } from "../memory/retrieve.js";

export type PlanGateId = "requirements" | "epic" | "backlog";
export const PLAN_GATES: PlanGateId[] = ["requirements", "epic", "backlog"];
export const PLAN_STAGES: PlanStageId[] = ["requirements", "epic", "stories"];
/** The gate checked after each stage. The backlog gate always applies: nothing reaches Jira unapproved. */
export const GATE_AFTER: Record<PlanStageId, PlanGateId> = { requirements: "requirements", epic: "epic", stories: "backlog" };

export type PlanStatus = "running" | "waiting-gate" | "changes-requested" | "escalated" | "budget-stopped" | "killed" | "previewed" | "published";

export interface PlanState {
  planId: string;
  epicKey: string;
  requestedBy: string;
  /** Fixed at plan start: a live plan never resumes dry-run output, nor the other way round (start over instead). */
  mode?: RunMode;
  /** Open questions answered at gates: shown to later stages and written into the documents and Jira. */
  answers?: GateAnswer[];
  status: PlanStatus;
  reason?: string;
  tier: RiskTier;
  tierReasons: string[];
  /** Optional brief (PRD, notes) given with --brief, repo-relative or absolute. */
  brief?: string;
  stages: Partial<Record<PlanStageId, StageState>>;
  gates: Partial<Record<PlanGateId, GateState>>;
  outputs: PlanOutputs;
  costUsd: number;
  published: {
    epicUpdatedAt?: string;
    /** The epic's description before the first update, kept so re-publishing never nests it. */
    originalDescription?: Adf | null;
    /** Story id -> Jira key. Publishing is idempotent: stories with a key are not created again. */
    stories: Record<string, string>;
    /** "S1>S3": S1 blocks S3. */
    links: string[];
    summaryCommentAt?: string;
  };
  /** Agent memory this plan recalls from: pinned at plan start so every stage sees the same memory. */
  memory?: { snapshot: MemorySnapshot; snapshots?: MemorySnapshot[] };
  /** Confluence pages the harness keeps for this epic. */
  confluence?: { epic?: PageRef; stories?: PageRef; storyPages?: Record<string, PageRef> };
  startedAt: string;
  updatedAt: string;
}

export const planDir = (repo: string, key: string) => join(harnessDir(repo), "plans", key);

export function loadPlan(repo: string, key: string): PlanState | null {
  const p = join(planDir(repo, key), "state.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as PlanState) : null;
}

export function savePlan(repo: string, s: PlanState): void {
  const dir = planDir(repo, s.epicKey);
  mkdirSync(dir, { recursive: true });
  s.updatedAt = new Date().toISOString();
  writeFileSync(join(dir, "state.json"), JSON.stringify(s, null, 2));
}

export const planDocs = (key: string) => ({
  requirements: `docs/agenticrig/${key}/requirements.md`,
  epic: `docs/agenticrig/${key}/epic.md`,
  stories: `docs/agenticrig/${key}/stories.md`,
});

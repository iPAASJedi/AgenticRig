import { existsSync, readFileSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Dry run or live, fixed when a plan or delivery run starts.
 *
 * A dry run's outputs are the offline agent's placeholder content, so they must never become the
 * approved input of a live run (and a dry run must not continue a live one with placeholders).
 * Changing mode means starting over: the old plan or run is kept, renamed, as evidence.
 */
export type RunMode = "dry-run" | "live";

export const modeOf = (dryRun: boolean): RunMode => (dryRun ? "dry-run" : "live");

/** The mode a plan or run started in: its state, or, for states written before modes were recorded, its first start record. */
export function recordedMode(state: { mode?: RunMode } | null | undefined, auditPath: string): RunMode | undefined {
  if (state?.mode) return state.mode;
  if (!existsSync(auditPath)) return undefined;
  for (const line of readFileSync(auditPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as { type?: string; dryRun?: unknown };
      if (e.type === "plan.start" || e.type === "run.start") return typeof e.dryRun === "boolean" ? modeOf(e.dryRun) : undefined;
    } catch { /* skip a damaged line; verify-audit reports it */ }
  }
  return undefined;
}

export class ModeMismatchError extends Error {
  constructor(message: string, readonly recorded: RunMode, readonly requested: RunMode) {
    super(message);
    this.name = "ModeMismatchError";
  }
}

/** The refusal, or undefined when the modes agree (or the old mode is unknown). */
export function modeMismatch(kind: "plan" | "run", key: string, recorded: RunMode | undefined, requested: RunMode, repoFlag = ""): ModeMismatchError | undefined {
  if (!recorded || recorded === requested) return undefined;
  const what = kind === "plan" ? "plan" : "delivery run";
  const outputs = kind === "plan" ? "its requirements, epic and stories" : "its spec, design, tests and code";
  const cmd = `agenticrig ${kind} ${key}${repoFlag}`;
  const archived = `.agenticrig/${kind === "plan" ? "plans" : "runs"}/${key}.${recorded}-<time>`;
  const msg = recorded === "dry-run"
    ? `${key} has a ${what} that was started as a dry run: ${outputs} are the offline agent's placeholder content, and any gate approved on it approved placeholders. A live run will not build on it.\n` +
      `Start over live with: ${cmd} --start-over\n(The dry run is kept as ${archived}.)`
    : `${key} has a ${what} that was started live, with real agent output. A dry run would continue it with placeholder content.\n` +
      `Continue it live with: ${cmd}\nor start over as a dry run with: ${cmd} --dry-run --start-over\n(The live ${what} is kept as ${archived}.)`;
  return new ModeMismatchError(msg, recorded, requested);
}

/** Rename a plan or run directory out of the way, keeping it as evidence. Returns the new path. */
export function archiveDir(dir: string, mode: RunMode | undefined): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  let target = join(dirname(dir), `${basename(dir)}.${mode ?? "previous"}-${stamp}`);
  for (let n = 2; existsSync(target); n++) target = join(dirname(dir), `${basename(dir)}.${mode ?? "previous"}-${stamp}-${n}`);
  renameSync(dir, target);
  return target;
}

/** The line a dry-run gate request starts with, so nobody mistakes placeholders for real output. */
export const DRY_RUN_GATE_NOTE = "DRY RUN: you are approving placeholder content from the offline agent, not real agent output. Nothing is written to Jira or GitHub.";

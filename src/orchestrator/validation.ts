import type { SensorResult } from "../sensors/runner.js";

export interface FailedAttempt { attempt: number; failed: SensorResult[]; agentError?: string; denials: number }

const firstLines = (s: string, n = 3) => s.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, n).join(" / ").replace(/\|/g, "\\|").slice(0, 300);

/**
 * The validation report for one stage, as Markdown for a Jira comment: every check with its result,
 * and what failed on earlier attempts. Check details never contain matched secret or sensitive values.
 */
export function validationReport(p: {
  stage: string; outcome: "passed" | "failed"; attempts: number; maxAttempts: number; results: SensorResult[]; history: FailedAttempt[]; runId: string;
}): string {
  const head = p.outcome === "passed"
    ? `**[AgenticRig] Validation passed: ${p.stage}** (attempt ${p.attempts} of ${p.maxAttempts})`
    : `**[AgenticRig] Validation failed: ${p.stage}** after ${p.attempts} attempt${p.attempts === 1 ? "" : "s"}. The run has stopped and needs a person.`;
  const rows = p.results.length
    ? ["| Check | Result | Detail |", "| --- | --- | --- |", ...p.results.map((r) => `| ${r.name} | ${r.ok ? "passed" : r.optional ? "warning" : "failed"} | ${r.ok ? "" : firstLines(r.details)} |`)]
    : ["No checks ran for this stage."];
  const earlier = p.history.filter((h) => p.outcome === "failed" ? h.attempt < p.attempts : true);
  const fixed = earlier.length
    ? ["", p.outcome === "passed" ? "Earlier attempts, sent back to the agent with this feedback and fixed:" : "Earlier attempts:",
      ...earlier.map((h) => `- Attempt ${h.attempt}: ${[...h.failed.map((f) => `${f.name} (${firstLines(f.details, 1)})`), ...(h.agentError ? [`agent: ${firstLines(h.agentError, 1)}`] : [])].join("; ") || "no check result"}${h.denials ? `; ${h.denials} action(s) blocked by the guard` : ""}`)]
    : [];
  return [head, "", ...rows, ...fixed, "", `Run ${p.runId}. Full evidence: .agenticrig/runs/<key>/audit.jsonl`].join("\n");
}

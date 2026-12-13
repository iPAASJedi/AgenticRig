import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface CriterionCoverage {
  id: string;
  criterion: string;
  tests: string[];
  covered: boolean;
}

export interface TraceabilityInput {
  issueKey: string;
  specPath: string;
  commit?: string;
  pullRequestUrl?: string;
  approvals: { gate: string; by: string; at: string }[];
  criteria: CriterionCoverage[];
}

const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** One row per acceptance criterion: requirement -> spec -> tests -> result -> commit -> approvals. */
export function writeTraceability(path: string, t: TraceabilityInput): { uncovered: string[] } {
  const header = ["issue", "criterion_id", "criterion", "spec", "tests", "covered", "commit", "pull_request", "approvals"];
  const approvals = t.approvals.map((a) => `${a.gate}:${a.by}@${a.at}`).join("; ");
  const rows = t.criteria.map((c) => [
    t.issueKey, c.id, c.criterion, t.specPath, c.tests.join("; "), c.covered ? "yes" : "no",
    t.commit ?? "", t.pullRequestUrl ?? "", approvals,
  ]);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\n") + "\n");
  return { uncovered: t.criteria.filter((c) => !c.covered).map((c) => c.id) };
}

/** Markdown table for PR descriptions and Jira comments. */
export function traceabilityMarkdown(t: TraceabilityInput): string {
  const lines = ["| Criterion | Tests | Covered |", "| --- | --- | --- |"];
  for (const c of t.criteria) lines.push(`| ${c.id}: ${c.criterion} | ${c.tests.join(", ") || "none"} | ${c.covered ? "yes" : "NO"} |`);
  return lines.join("\n");
}

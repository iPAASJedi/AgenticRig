import type { StageDef } from "../config/schema.js";
import type { WorkItem } from "../integrations/jira/client.js";
import type { RunState } from "./state.js";

/** The artifact each stage leaves behind, by convention. Agents are told where to find them. */
export function artifactPaths(key: string) {
  return {
    spec: `specs/${key}.md`,
    discovery: `docs/agenticrig/${key}/discovery.md`,
    design: `docs/agenticrig/${key}/design.md`,
    releaseNotes: `docs/agenticrig/${key}/release-notes.md`,
  };
}

/** First-attempt task prompt for a stage. Facts only; behaviour lives in the stage's role prompt. */
export function taskPrompt(stage: StageDef, item: WorkItem, state: RunState, writeScope: string[]): string {
  const a = artifactPaths(item.key);
  const lines = [
    `# Work item ${item.key}: ${item.summary}`,
    `Type: ${item.issueType} | Status: ${item.status || "n/a"} | Risk tier: ${state.tier} | Link: ${item.url}`,
    item.labels.length ? `Labels: ${item.labels.join(", ")}` : "",
    "",
    "## Description",
    item.description || "(no description)",
    "",
    `## Your stage: ${stage.id}`,
    stage.description,
    "",
    "## Artifacts from earlier stages",
    `- Spec: ${a.spec}`,
    state.stages.discovery?.status === "passed" ? `- Discovery notes: ${a.discovery}` : "",
    state.stages.design?.status === "passed" ? `- Design and file plan: ${a.design}` : "",
    state.filePlan.length ? `- Agreed file plan: ${state.filePlan.join(", ")}` : "",
    state.criteria.length ? `- Acceptance criteria: ${state.criteria.map((c) => `${c.id} ${c.criterion}`).join("; ")}` : "",
    "",
    "## Limits the harness enforces",
    writeScope.length ? `- You may write only to: ${writeScope.join(", ")}` : "- This stage is read-only.",
    stage.bashAllow.length ? `- Shell commands allowed: ${stage.bashAllow.join(", ")}` : "- No shell commands.",
    "- If the spec does not answer a question, record it rather than guessing.",
    "- Finish by returning the structured output this stage asks for.",
  ];
  const fb = state.stages[stage.id]?.feedback;
  if (fb) lines.push("", "## Reviewer feedback from the last gate", fb);
  return lines.filter((l, i, arr) => !(l === "" && arr[i - 1] === "")).join("\n");
}

/** Retry prompt: the specific failures, verbatim from the sensors and guards. */
export function feedbackPrompt(sensorText: string, denials: { tool: string; reason: string }[]): string {
  const parts = ["The harness checked your work and it is not done yet. Fix exactly these problems, then return the structured output again."];
  if (denials.length) parts.push("## Actions the guard blocked", ...denials.map((d) => `- ${d.tool}: ${d.reason}`));
  if (sensorText) parts.push(sensorText);
  return parts.join("\n\n");
}

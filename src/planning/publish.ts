import type { PlanningConfig } from "../config/schema.js";
import { markdownToAdf } from "../integrations/jira/adf.js";
import type { Adf, JiraClient } from "../integrations/jira/client.js";
import { coverage } from "./quality.js";
import { epicMarkdown, storyMarkdown } from "./render.js";
import type { PlanState } from "./state.js";

/** Jira labels cannot contain spaces. */
const label = (l: string) => l.trim().replace(/\s+/g, "-");

export interface JiraWrite { action: "update-epic" | "comment-epic" | "create-story" | "link" | "summary-comment"; target: string; payload: unknown }

/** Everything publishing would send, in order. Used for the dry-run preview and the gate summary. */
export function publishPlanPayloads(s: PlanState, cfg: PlanningConfig, projectKey: string): JiraWrite[] {
  const { requirements: r, epic: e, stories: st } = s.outputs;
  if (!r || !e || !st) throw new Error("Plan is incomplete: requirements, epic and stories are all needed before publishing.");
  const reqs = r.requirements;
  const writes: JiraWrite[] = [];
  const enhanced = markdownToAdf(epicMarkdown(s.epicKey, e, reqs, undefined, s.answers));
  if (cfg.epicUpdate === "description") {
    const orig = s.published.originalDescription;
    const description = { ...enhanced, content: [...enhanced.content, ...(orig?.content?.length ? [{ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Original description" }] }, ...orig.content] : [])] };
    writes.push({ action: "update-epic", target: s.epicKey, payload: { fields: { description, ...(cfg.renameEpic ? { summary: e.title } : {}) }, update: { labels: cfg.labels.map((l) => ({ add: label(l) })) } } });
  } else {
    writes.push({ action: "comment-epic", target: s.epicKey, payload: enhanced });
  }
  for (const story of st.stories) {
    writes.push({
      action: "create-story", target: story.id,
      payload: {
        project: { key: projectKey }, issuetype: { name: cfg.storyIssueType }, parent: { key: s.epicKey },
        summary: story.title, description: markdownToAdf(storyMarkdown(s.epicKey, story, s.published.stories)),
        labels: [...new Set([...cfg.labels, ...story.labels].map(label).filter(Boolean))],
        ...(cfg.storyPointsField ? { [cfg.storyPointsField]: story.estimate } : {}),
      },
    });
  }
  for (const story of st.stories) for (const dep of story.dependsOn) writes.push({ action: "link", target: `${dep}>${story.id}`, payload: { type: cfg.dependencyLinkType, outward: dep, inward: story.id } });
  writes.push({ action: "summary-comment", target: s.epicKey, payload: null });
  return writes;
}

function summaryMarkdown(s: PlanState): string {
  const { requirements: r, stories: st } = s.outputs;
  const cov = coverage(r!.requirements, st!.stories);
  const uncovered = [...cov].filter(([, v]) => !v.length).map(([k]) => k);
  const by = Object.entries(s.gates).filter(([, g]) => g?.status === "approved").map(([gate, g]) => `${gate} by ${g!.by}`).join(", ");
  return [
    "**[AgenticRig] Backlog published**", "",
    `${st!.stories.length} stories, ${st!.stories.reduce((n, x) => n + x.estimate, 0)} points, from ${r!.requirements.length} requirements. Approved: ${by || "n/a"}.`, "",
    "| Story | Issue | Points | Requirements |", "| --- | --- | --- | --- |",
    ...st!.stories.map((x) => `| ${x.id} ${x.title} | ${s.published.stories[x.id] ?? "-"} | ${x.estimate} | ${x.requirementIds.join(", ")} |`), "",
    uncovered.length ? `Requirements without a story: ${uncovered.join(", ")}.` : "Every requirement is covered by at least one story.",
    `Evidence: .agenticrig/plans/${s.epicKey}/ (audit.jsonl, requirements-trace.csv).`,
  ].join("\n");
}

/**
 * Write the approved plan to Jira. Idempotent and resumable: progress is saved in `s.published`
 * after every call (via `save`), so a failure part-way can be re-run without duplicates.
 */
/** Thrown when the kill switch is set part-way through publishing; progress up to it is saved. */
export class PublishHalted extends Error {
  constructor() { super("Kill switch set during publishing"); this.name = "PublishHalted"; }
}

export async function publishPlan(jira: JiraClient, s: PlanState, cfg: PlanningConfig, projectKey: string, save: () => void, log: (m: string) => void, halted: () => boolean = () => false): Promise<void> {
  if (halted()) throw new PublishHalted();
  if (s.published.originalDescription === undefined && cfg.epicUpdate === "description") {
    s.published.originalDescription = await jira.getDescriptionAdf(s.epicKey);
    save();
  }
  for (const w of publishPlanPayloads(s, cfg, projectKey)) {
    // Checked before every write, so a kill stops publishing between two Jira calls.
    if (halted()) throw new PublishHalted();
    if (w.action === "update-epic" && !s.published.epicUpdatedAt) {
      const p = w.payload as { fields: Record<string, unknown>; update: Record<string, unknown> };
      await jira.updateIssue(s.epicKey, p.fields, p.update);
      s.published.epicUpdatedAt = new Date().toISOString();
      log(`  epic ${s.epicKey} updated`);
    } else if (w.action === "comment-epic" && !s.published.epicUpdatedAt) {
      await jira.addComment(s.epicKey, w.payload as Adf & { version: 1 });
      s.published.epicUpdatedAt = new Date().toISOString();
      log(`  enhanced epic posted as a comment on ${s.epicKey}`);
    } else if (w.action === "create-story" && !s.published.stories[w.target]) {
      const { key } = await jira.createIssue(w.payload as Record<string, unknown>);
      s.published.stories[w.target] = key;
      log(`  ${w.target} -> ${key}`);
    } else if (w.action === "link" && !s.published.links.includes(w.target)) {
      const p = w.payload as { type: string; outward: string; inward: string };
      await jira.linkIssues(p.type, s.published.stories[p.outward], s.published.stories[p.inward]);
      s.published.links.push(w.target);
    } else if (w.action === "summary-comment" && !s.published.summaryCommentAt) {
      await jira.addComment(s.epicKey, markdownToAdf(summaryMarkdown(s)));
      s.published.summaryCommentAt = new Date().toISOString();
    } else continue;
    save();
  }
}

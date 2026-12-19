import type { PlanningConfig } from "../config/schema.js";
import type { EpicOutput, Requirement, RequirementsOutput, Story, StoriesOutput } from "./types.js";

/**
 * Deterministic checks on planning output: the planning equivalent of sensors. Each returns a
 * list of specific problems ("verbose failure") that goes back to the agent; [] means pass.
 */

/** Unbounded and subjective terms (after ISO/IEC/IEEE 29148, 5.2.7). Whole words only. */
export const VAGUE_TERMS = [
  "user-friendly", "user friendly", "easy", "easily", "simple", "intuitive", "fast", "quickly", "efficient", "efficiently",
  "robust", "seamless", "seamlessly", "flexible", "state-of-the-art", "best", "optimal", "minimal", "sufficient", "adequate",
  "appropriate", "as appropriate", "if possible", "as applicable", "as needed", "where possible", "etc", "and/or",
  "tbd", "tbc", "to be determined", "but not limited to", "approximately", "significant", "normally", "generally", "various",
];

const CORE_STANDARDS = ["WCAG", "OWASP", "ASVS", "ISO", "IEC", "SOC ?2", "TLS", "NIST", "PCI", "GDPR", "FIPS", "AES"];

function measurableRegex(extraStandards: string[]): RegExp {
  const escaped = extraStandards.filter(Boolean).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const all = [...CORE_STANDARDS, ...escaped];
  return new RegExp(`\\d|\\b(${all.join("|")})\\b`, "i");
}
const ID = { functional: /^FR-\d+$/, "non-functional": /^NFR-\d+$/ } as const;

function vagueIn(text: string, terms: string[]): string[] {
  const t = text.toLowerCase();
  return terms.filter((v) => new RegExp(`(^|[^a-z-])${v.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}([^a-z-]|$)`).test(t));
}

const terms = (cfg: PlanningConfig) => [...VAGUE_TERMS, ...cfg.vagueTerms.map((v) => v.toLowerCase())];
const blank = (s: string | undefined) => !s || !s.trim();

export function checkRequirements(out: RequirementsOutput | undefined, cfg: PlanningConfig): string[] {
  if (!out || !Array.isArray(out.requirements)) return ["No structured requirements were returned."];
  const p: string[] = [];
  const reqs = out.requirements;
  if (!reqs.some((r) => r.type === "functional")) p.push("There are no functional requirements (FR-n).");
  if (!reqs.some((r) => r.type === "non-functional")) p.push("There are no non-functional requirements (NFR-n).");
  const seen = new Set<string>();
  const measurable = measurableRegex(cfg.measurableStandards ?? []);
  for (const r of reqs) {
    const at = r.id || "(no id)";
    if (seen.has(r.id)) p.push(`${at}: duplicate id.`);
    seen.add(r.id);
    if (!ID[r.type]?.test(r.id)) p.push(`${at}: ${r.type} requirements need ids like ${r.type === "functional" ? "FR-1" : "NFR-1"}.`);
    if (blank(r.statement)) { p.push(`${at}: statement is empty.`); continue; }
    if (!/\b(shall|must)\b/i.test(r.statement)) p.push(`${at}: write the statement with "shall" so it reads as a requirement: "${r.statement.slice(0, 80)}".`);
    if ((r.statement.match(/\bshall\b/gi) ?? []).length > 1) p.push(`${at}: one requirement per statement; it has more than one "shall". Split it.`);
    const vague = vagueIn(`${r.statement} ${r.acceptance}`, terms(cfg));
    if (vague.length) p.push(`${at}: replace vague wording (${vague.join(", ")}) with something a tester can check.`);
    if (blank(r.acceptance)) p.push(`${at}: acceptance (fit criterion) is empty.`);
    else if (r.type === "non-functional" && !measurable.test(r.acceptance)) p.push(`${at}: an NFR needs a measurable fit criterion: a number with a unit (e.g. "p95 under 300 ms") or a named standard (e.g. WCAG 2.2 AA). Got "${r.acceptance.slice(0, 80)}".`);
    if (blank(r.source)) p.push(`${at}: say where it came from (source).`);
  }
  const cats = new Set(reqs.filter((r) => r.type === "non-functional").map((r) => r.category.toLowerCase().trim()));
  const missing = cfg.requiredNfrCategories.filter((c) => !cats.has(c.toLowerCase()));
  if (missing.length) p.push(`Missing non-functional categories this project requires: ${missing.join(", ")}. Add at least one NFR for each, or one that says why the category does not apply and how that was confirmed.`);
  return p;
}

export function checkEpic(out: EpicOutput | undefined, reqs: Requirement[]): string[] {
  if (!out || blank(out.title)) return ["No structured epic was returned."];
  const p: string[] = [];
  if (out.title.length > 100) p.push(`Title is ${out.title.length} characters; keep it under 100.`);
  if (blank(out.problem)) p.push("Problem statement is empty.");
  if (blank(out.outcome)) p.push("Outcome is empty: say what changes for whom when the epic is done.");
  if (!out.personas?.length) p.push("Name at least one persona.");
  if (!out.scopeIn?.length) p.push("In-scope list is empty.");
  if (!out.scopeOut?.length) p.push("Out-of-scope list is empty. Naming what is out prevents scope creep.");
  if (!out.successMetrics?.length) p.push("Add at least one success metric.");
  out.successMetrics?.forEach((m, i) => {
    if (!/\d/.test(m.target ?? "")) p.push(`Success metric ${i + 1} (${m.metric}): the target needs a number, e.g. "from 18% to under 10% within 90 days".`);
  });
  const ids = new Set(reqs.map((r) => r.id));
  const unknown = (out.requirementIds ?? []).filter((id) => !ids.has(id));
  if (unknown.length) p.push(`Unknown requirement ids: ${unknown.join(", ")}.`);
  const musts = reqs.filter((r) => r.priority === "must" && !(out.requirementIds ?? []).includes(r.id)).map((r) => r.id);
  if (musts.length) p.push(`The epic must carry every "must" requirement; missing: ${musts.join(", ")}.`);
  return p;
}

/** Story ids in a dependency cycle, or [] when there is none. */
export function dependencyCycle(stories: Story[]): string[] {
  const deps = new Map(stories.map((s) => [s.id, s.dependsOn ?? []]));
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string): string[] => {
    if (state.get(id) === 2) return [];
    if (state.get(id) === 1) return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, 1);
    stack.push(id);
    for (const d of deps.get(id) ?? []) {
      if (!deps.has(d)) continue;
      const c = visit(d);
      if (c.length) return c;
    }
    stack.pop();
    state.set(id, 2);
    return [];
  };
  for (const id of deps.keys()) {
    const c = visit(id);
    if (c.length) return c;
  }
  return [];
}

const GENERIC_PERSONA = /^(a |an |the )?(user|users|person|someone|customer)$/i;

/** INVEST checks on each story, plus requirement coverage across the set. */
export function checkStories(out: StoriesOutput | undefined, reqs: Requirement[], cfg: PlanningConfig): string[] {
  if (!out || !Array.isArray(out.stories) || !out.stories.length) return ["No stories were returned."];
  const p: string[] = [];
  const ids = new Set<string>();
  const titles = new Map<string, string>();
  const reqIds = new Set(reqs.map((r) => r.id));
  for (const s of out.stories) {
    const at = s.id || "(no id)";
    if (!/^S\d+$/.test(s.id)) p.push(`${at}: story ids are S1, S2, ...`);
    if (ids.has(s.id)) p.push(`${at}: duplicate id.`);
    ids.add(s.id);
    const t = (s.title ?? "").trim().toLowerCase();
    if (titles.has(t)) p.push(`${at}: same title as ${titles.get(t)}.`);
    titles.set(t, s.id);
    if (blank(s.asA) || blank(s.iWant) || blank(s.soThat)) p.push(`${at}: needs all three parts: as a <persona>, I want <capability>, so that <benefit>.`);
    else {
      if (GENERIC_PERSONA.test(s.asA.trim())) p.push(`${at}: "${s.asA}" is too generic. Name the persona (e.g. "operations analyst", "returning customer").`);
      if (s.soThat.trim().toLowerCase() === s.iWant.trim().toLowerCase()) p.push(`${at}: "so that" repeats "I want"; state the benefit (Valuable).`);
    }
    const acs = s.acceptanceCriteria ?? [];
    if (!acs.length) p.push(`${at}: add acceptance criteria (Testable).`);
    if (acs.length > cfg.maxCriteriaPerStory) p.push(`${at}: ${acs.length} acceptance criteria is more than ${cfg.maxCriteriaPerStory}; split the story (Small).`);
    for (const c of acs) {
      if (blank(c.given) || blank(c.when) || blank(c.then)) p.push(`${at} ${c.id}: Given, When and Then must all be filled in.`);
      const vague = vagueIn(`${c.given} ${c.when} ${c.then}`, terms(cfg));
      if (vague.length) p.push(`${at} ${c.id}: replace vague wording (${vague.join(", ")}) with a concrete, observable result.`);
    }
    if (!cfg.storyPointScale.includes(s.estimate)) p.push(`${at}: estimate ${s.estimate} is not on the scale ${cfg.storyPointScale.join(", ")}.`);
    else if (s.estimate > cfg.maxStoryPoints) p.push(`${at}: ${s.estimate} points is above ${cfg.maxStoryPoints}; split it into smaller stories (Small).`);
    if (!s.requirementIds?.length) p.push(`${at}: trace it to at least one requirement.`);
    const unknown = (s.requirementIds ?? []).filter((r) => !reqIds.has(r));
    if (unknown.length) p.push(`${at}: unknown requirement ids ${unknown.join(", ")}.`);
    if ((s.dependsOn ?? []).includes(s.id)) p.push(`${at}: depends on itself.`);
  }
  for (const s of out.stories) {
    const bad = (s.dependsOn ?? []).filter((d) => !ids.has(d));
    if (bad.length) p.push(`${s.id}: depends on unknown stories ${bad.join(", ")}.`);
  }
  const cycle = dependencyCycle(out.stories);
  if (cycle.length) p.push(`Dependency cycle: ${cycle.join(" -> ")}. Stories must be orderable (Independent).`);
  const covered = new Set(out.stories.flatMap((s) => s.requirementIds ?? []));
  const uncovered = reqs.filter((r) => (r.priority === "must" || r.priority === "should" || r.type === "non-functional") && r.priority !== "wont" && !covered.has(r.id)).map((r) => r.id);
  if (uncovered.length) p.push(`Requirements no story covers: ${uncovered.join(", ")}. Every must/should requirement and every NFR needs a story (an NFR can be an acceptance criterion on the stories it constrains).`);
  return p;
}

/** Requirement id -> story ids, for the trace matrix. */
export function coverage(reqs: Requirement[], stories: Story[]): Map<string, string[]> {
  return new Map(reqs.map((r) => [r.id, stories.filter((s) => s.requirementIds.includes(r.id)).map((s) => s.id)]));
}

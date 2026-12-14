import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import picomatch from "picomatch";
import type { DesignOutput } from "../agents/outputs.js";

/**
 * The design contract: deterministic checks on the architect's structured output and design
 * document. The file plan becomes the build stage's write scope, so it must be narrow, must not
 * hand the build stage the tests, and must agree with the document the reviewer approves.
 */

export interface DesignCheckInput {
  cwd: string;
  designPath: string;
  /** Acceptance criterion ids from intake. */
  criteria: string[];
  protectedPaths: string[];
  /** The test stage's write scope: the build stage must not get these. */
  testScope: string[];
  /** Agent guidance and pipeline configuration no agent may change. */
  readOnlyPaths?: string[];
}

/** Criterion ids in the spec file: people may have edited it since intake, and it is what the gates approved. */
export function specCriteria(cwd: string, key: string, fallback: string[]): string[] {
  const p = join(cwd, "specs", `${key}.md`);
  if (!existsSync(p)) return fallback;
  const ids = [...new Set(readFileSync(p, "utf8").match(/\bAC\d+\b/g) ?? [])];
  return ids.length ? ids : fallback;
}

const MANIFESTS = /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|Pipfile|go\.mod|pom\.xml|build\.gradle(\.kts)?|Cargo\.toml|[^/]+\.csproj|Gemfile)$/;
const opts = { dot: true };

/** Too broad to be a write scope: everything, a whole top-level directory, or any-depth from the root. */
function tooBroad(entry: string): boolean {
  const e = entry.replace(/\/+$/, "");
  if (/^(\*\*?)(\/\*\*?)*(\/\*(\.\*)?)?$/.test(e)) return true; // **, *, **/*, */**, ...
  if (e.startsWith("**/")) return true;
  const firstGlob = e.search(/[*?[{]/);
  if (firstGlob === -1) return false;
  const fixed = e.slice(0, firstGlob).split("/").filter(Boolean);
  return fixed.length < 2; // src/** or src/*.ts: needs at least src/<module>/
}

const covers = (plan: string[], file: string) => plan.some((p) => p === file || picomatch.isMatch(file, p, opts));

export function checkDesign(out: DesignOutput | undefined, c: DesignCheckInput): string[] {
  if (!out || !Array.isArray(out.filePlan)) return ["No structured design was returned."];
  const p: string[] = [];
  const plan = out.filePlan.map((f) => f.trim()).filter(Boolean);
  if (!plan.length) p.push("filePlan is empty: the build stage would not be allowed to change anything.");
  const seen = new Set<string>();
  for (const f of plan) {
    if (seen.has(f)) p.push(`filePlan lists "${f}" twice.`);
    seen.add(f);
    if (f.startsWith("/") || /(^|\/)\.\.(\/|$)/.test(f) || f.includes("\\")) { p.push(`"${f}" is not a repo-relative path.`); continue; }
    if (tooBroad(f)) p.push(`"${f}" is too broad. Use exact files, or a glob for a new directory at least two levels deep (e.g. src/notifications/**).`);
    if (picomatch.isMatch(f, c.protectedPaths, opts) || c.protectedPaths.some((g) => picomatch.isMatch(g.replace(/\*+/g, "x"), f, opts))) p.push(`"${f}" is or covers a protected path; the harness will refuse it. Take it out and explain why it is needed under openQuestions.`);
    const ro = c.readOnlyPaths ?? [];
    if (ro.length && (picomatch.isMatch(f, ro, opts) || ro.some((g) => picomatch.isMatch(g.replace(/\*\*\//g, "").replace(/\*/g, "x"), f, opts)))) p.push(`"${f}" is agent guidance or pipeline configuration (CLAUDE.md, prompts, packs, .claude, CI), which no agent may change. Remove it and raise the change as an open question for a person.`);
    if (picomatch.isMatch(f, c.testScope, opts) || c.testScope.some((g) => picomatch.isMatch(g.replace(/\*\*\//g, "").replace(/\*/g, "x"), f, opts))) p.push(`"${f}" is a test path. Tests belong to the test stage and the build stage must not edit them; remove it from filePlan.`);
  }
  const trace = Array.isArray(out.criteriaTrace) ? out.criteriaTrace : [];
  const traced = new Set(trace.map((t) => t.criterion));
  const missing = c.criteria.filter((id) => !traced.has(id));
  if (missing.length) p.push(`criteriaTrace has no entry for ${missing.join(", ")}. Every acceptance criterion needs one.`);
  const unknown = [...traced].filter((id) => c.criteria.length && !c.criteria.includes(id));
  if (unknown.length) p.push(`criteriaTrace refers to criteria the spec does not have: ${unknown.join(", ")}.`);
  for (const t of trace) {
    if (!t.approach?.trim()) p.push(`${t.criterion}: say how the design satisfies it (approach is empty).`);
    if (!t.files?.length) p.push(`${t.criterion}: list the files that implement it.`);
    const outside = (t.files ?? []).filter((f) => !covers(plan, f) && !picomatch.isMatch(f, c.testScope, opts));
    if (outside.length) p.push(`${t.criterion}: ${outside.join(", ")} not covered by filePlan.`);
  }
  if (out.newDependencies?.length && !plan.some((f) => MANIFESTS.test(f))) p.push(`New dependencies (${out.newDependencies.map((d) => d.name).join(", ")}) need the dependency manifest (e.g. package.json) in filePlan.`);
  for (const d of out.newDependencies ?? []) if (!d.reason?.trim()) p.push(`New dependency ${d.name}: give the reason.`);
  for (const a of out.adrs ?? []) {
    if (!/^docs\/adr\/[^/]+\.md$/.test(a)) p.push(`ADR "${a}" must be a markdown file directly under docs/adr/.`);
    else if (!existsSync(join(c.cwd, a))) p.push(`ADR "${a}" is listed but was not written.`);
  }
  const docPath = join(c.cwd, c.designPath);
  if (existsSync(docPath)) {
    const doc = readFileSync(docPath, "utf8");
    const notInDoc = plan.filter((f) => !doc.includes(f));
    if (notInDoc.length) p.push(`The design document's file plan must match filePlan; the document does not mention: ${notInDoc.join(", ")}.`);
    const acsNotInDoc = c.criteria.filter((id) => !new RegExp(`\\b${id}\\b`).test(doc));
    if (acsNotInDoc.length) p.push(`The design document's acceptance criteria trace does not mention ${acsNotInDoc.join(", ")}.`);
    for (const a of out.adrs ?? []) if (!doc.includes(a.split("/").pop()!.replace(/\.md$/, ""))) p.push(`The design document does not reference ADR ${a}.`);
  }
  return p;
}

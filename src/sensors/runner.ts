import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import picomatch from "picomatch";
import type { PatternSensor } from "../config/load.js";
import type { SensorDef } from "../config/schema.js";
import { git, sh, tail } from "../util/exec.js";
import { SECRET_SENSOR, formatHits, scanText } from "./patterns.js";
import { errorsOnly, formatFhirIssues, isFhirCandidate, newIssues, validateFhirText } from "../fhir/validate.js";
import { validateWithJar, validateWithServer } from "../fhir/external.js";

export interface SensorResult {
  name: string;
  ok: boolean;
  optional: boolean;
  /** Empty on success ("silent success"); specific and actionable on failure ("verbose failure"). */
  details: string;
}

export interface SensorContext {
  cwd: string;
  issueKey: string;
  /** Commit the run started from; drift and content scans look at changes since then. */
  baseRef: string;
  /** Union of write scopes of every stage run so far. */
  allowedScope: string[];
  packSensors: PatternSensor[];
  /** This stage's write scope, and file hashes taken when the stage started. */
  stageScope: string[];
  stageSnapshot: Map<string, string>;
}

/** Content hashes of every changed file, so a stage can prove it changed something itself. */
export function snapshot(cwd: string, baseRef: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const f of changedFiles(cwd, baseRef)) {
    const abs = join(cwd, f.path);
    m.set(f.path, existsSync(abs) ? createHash("sha1").update(readFileSync(abs)).digest("hex") : "deleted");
  }
  return m;
}

const TEST_FILE = ["**/*.test.*", "**/*.spec.*", "**/test/**", "**/tests/**", "**/__tests__/**", "**/*_test.*", "**/test_*.*"];
const SKIP_MARKERS = /\b(it|test|describe)\.(skip|only)\(|\bx(it|describe)\(|@Disabled|@Ignore|pytest\.mark\.skip|t\.Skip\(/;

/** Files changed since baseRef. Status: A/M/D/R from git, U for untracked (new, not yet added). */
export function changedFiles(cwd: string, baseRef: string): { path: string; status: string }[] {
  const tracked = git(["diff", "--name-status", baseRef], cwd).split("\n").filter(Boolean).map((l) => {
    const [status, ...rest] = l.split("\t");
    return { status: status[0], path: rest[rest.length - 1] };
  });
  const untracked = git(["ls-files", "--others", "--exclude-standard"], cwd).split("\n").filter(Boolean).map((p) => ({ status: "U", path: p }));
  return [...tracked, ...untracked];
}

function addedLines(cwd: string, baseRef: string, path: string, untracked: boolean): string[] {
  if (untracked) return existsSync(join(cwd, path)) ? readFileSync(join(cwd, path), "utf8").split("\n") : [];
  return git(["diff", "-U0", baseRef, "--", path], cwd).split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1));
}

function runDrift(ctx: SensorContext): string[] {
  const problems: string[] = [];
  for (const f of changedFiles(ctx.cwd, ctx.baseRef)) {
    if (f.path.startsWith(".agenticrig/")) continue;
    if (!picomatch.isMatch(f.path, ctx.allowedScope, { dot: true })) problems.push(`${f.path} changed but is outside the agreed file plan.`);
    if (f.status === "D" && picomatch.isMatch(f.path, TEST_FILE)) problems.push(`${f.path} is a test file and was deleted. Tests may be changed, not removed.`);
    if (f.status !== "D") {
      addedLines(ctx.cwd, ctx.baseRef, f.path, f.status === "U").forEach((line) => {
        if (SKIP_MARKERS.test(line)) problems.push(`${f.path} adds a skip/only marker: "${line.trim().slice(0, 80)}". Fix the test instead of skipping it.`);
      });
    }
  }
  return problems;
}

function runContentScan(ctx: SensorContext, sensors: PatternSensor[]): string[] {
  const problems: string[] = [];
  for (const f of changedFiles(ctx.cwd, ctx.baseRef)) {
    if (f.status === "D" || f.path.startsWith(".agenticrig/")) continue;
    const text = addedLines(ctx.cwd, ctx.baseRef, f.path, f.status === "U").join("\n");
    const hits = scanText(text, f.path, sensors);
    if (hits.length) problems.push(formatHits(hits, f.path));
  }
  return problems;
}

/** The file's text at baseRef, or "" when it did not exist then. */
function atBase(cwd: string, baseRef: string, path: string): string {
  try { return git(["show", `${baseRef}:${path}`], cwd); } catch { return ""; }
}

/**
 * FHIR R4 checks on changed .json/.ndjson files that hold FHIR resources.
 * 1. Built-in checks (always): only problems the change introduced count.
 * 2. FHIR_VALIDATE_URL set: the server's $validate on each changed resource.
 * 3. FHIR_VALIDATOR_JAR set: the official HL7 validator, with terminology and profiles.
 * Layers 2 and 3 judge the whole file. A server or validator that cannot run fails the sensor:
 * validity unknown is not validity proven.
 */
async function runFhir(def: Extract<SensorDef, { type: "builtin" }>, ctx: SensorContext): Promise<string[]> {
  const files = changedFiles(ctx.cwd, ctx.baseRef)
    .filter((f) => f.status !== "D" && !f.path.startsWith(".agenticrig/") && /\.(json|ndjson)$/i.test(f.path))
    .map((f) => ({ ...f, text: readFileSync(join(ctx.cwd, f.path), "utf8") }))
    .filter((f) => isFhirCandidate(f.path, f.text));
  if (!files.length) return [];
  const problems: string[] = [];
  for (const f of files) {
    const found = f.status === "U" || f.status === "A" ? (() => { const e = errorsOnly(validateFhirText(f.text, f.path)); return e.length ? formatFhirIssues(e, f.path) : ""; })() : newIssues(atBase(ctx.cwd, ctx.baseRef, f.path), f.text, f.path);
    if (found) problems.push(found);
  }
  if (problems.length) return problems; // fix the basics before asking a server

  const server = process.env.FHIR_VALIDATE_URL;
  if (server) {
    for (const f of files) {
      if (/\.ndjson$/i.test(f.path)) continue;
      const issues = await validateWithServer(JSON.parse(f.text), f.path, { base: server, profile: def.profile });
      if (issues.length) problems.push(formatFhirIssues(issues, f.path));
    }
  }
  const jar = process.env.FHIR_VALIDATOR_JAR;
  if (jar) {
    const issues = validateWithJar(files.map((f) => f.path), { jar, cwd: ctx.cwd, igs: def.igs, tx: process.env.FHIR_TX });
    if (issues.length) problems.push(formatFhirIssues(issues, "", 25));
  }
  return problems;
}

export async function runSensor(name: string, def: SensorDef, ctx: SensorContext): Promise<SensorResult> {
  if (def.type === "command") {
    const r = sh(def.command, ctx.cwd, def.timeoutSec);
    const passed = def.expect === "pass" ? r.code === 0 : r.code !== 0;
    const what = def.expect === "pass" ? "should pass" : "should fail (red phase: new tests must fail before code exists)";
    return {
      name, optional: def.optional, ok: passed,
      details: passed ? "" : `\`${def.command}\` ${what} but exited ${r.code}${r.timedOut ? " (timed out)" : ""}.\n${tail(r.stdout + "\n" + r.stderr)}`,
    };
  }
  let problems: string[] = [];
  switch (def.name) {
    case "file-exists": {
      const p = (def.path ?? "").replaceAll("{issue}", ctx.issueKey);
      problems = existsSync(join(ctx.cwd, p)) ? [] : [`Expected ${p} to exist. Write it before finishing.`];
      break;
    }
    case "drift":
      problems = runDrift(ctx);
      break;
    case "secrets":
      problems = runContentScan(ctx, [SECRET_SENSOR]);
      break;
    case "progress": {
      const now = snapshot(ctx.cwd, ctx.baseRef);
      const touched = [...now].filter(([p, h]) => ctx.stageSnapshot.get(p) !== h && !p.startsWith(".agenticrig/") && picomatch.isMatch(p, ctx.stageScope, { dot: true }));
      problems = touched.length ? [] : [`No file inside this stage's write scope (${ctx.stageScope.join(", ")}) was changed. The work is not done yet.`];
      break;
    }
    case "patterns":
      problems = ctx.packSensors.length ? runContentScan(ctx, ctx.packSensors) : [];
      break;
    case "fhir-r4":
      problems = await runFhir(def, ctx);
      break;
  }
  return { name, optional: def.optional ?? false, ok: problems.length === 0, details: problems.join("\n") };
}

/**
 * Sensor definitions for a stage that runs again after a rework. Its earlier work and the code built on it
 * already exist, so "something changed" (progress) and "tests fail before the code" (expect: fail) cannot be
 * required: the right answer may be to change nothing, and existing code may already pass. They still run
 * and are reported, as optional checks. Every other check (tests green, drift, secrets, review) still decides.
 */
export function forRework(defs: Record<string, SensorDef>): Record<string, SensorDef> {
  return Object.fromEntries(Object.entries(defs).map(([n, d]) =>
    (d.type === "builtin" && d.name === "progress") || (d.type === "command" && d.expect === "fail") ? [n, { ...d, optional: true }] : [n, d]));
}

/** Run a stage's sensors in order. Required failures make the stage fail. */
export async function runSensors(names: string[], defs: Record<string, SensorDef>, ctx: SensorContext): Promise<{ ok: boolean; results: SensorResult[] }> {
  const results: SensorResult[] = [];
  for (const n of names) {
    const def = defs[n];
    results.push(def ? await runSensor(n, def, ctx) : { name: n, ok: false, optional: false, details: `Unknown sensor "${n}" in config.` });
  }
  return { ok: results.every((r) => r.ok || r.optional), results };
}

/** Feedback text sent back to the agent when sensors fail. */
export function sensorFeedback(results: SensorResult[]): string {
  return results
    .filter((r) => !r.ok)
    .map((r) => `## Sensor failed: ${r.name}${r.optional ? " (optional)" : ""}\n${r.details}`)
    .join("\n\n");
}

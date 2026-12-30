import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import picomatch from "picomatch";
import type { PatternSensor } from "../config/load.js";
import type { SensorDef } from "../config/schema.js";
import type { PackSensorRunner } from "../packs/plugin.js";
import { git, sh, tail } from "../util/exec.js";
import { SECRET_SENSOR, formatHits, scanText } from "./patterns.js";
import { commandEnv } from "../guards/env.js";
import { wrapForSandbox, type SandboxPolicy } from "../guards/sandbox.js";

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
  /** Custom post-stage sensors registered by enabled vertical pack plugins. */
  packSensorRunners?: Record<string, PackSensorRunner>;
  /** This stage's write scope, and file hashes taken when the stage started. */
  stageScope: string[];
  stageSnapshot: Map<string, string>;
  /**
   * OS sandbox and environment allow-list for command sensors. Tests run code the agents wrote, so they get
   * the same limits as the agents' own shell. Absent (unit tests, tools): commands run as before.
   */
  sandbox?: SandboxPolicy;
  envAllow?: string[];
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

export async function runSensor(name: string, def: SensorDef, ctx: SensorContext): Promise<SensorResult> {
  if (def.type === "command") {
    let command = def.command;
    let env: Record<string, string> | undefined;
    let note = "";
    if (ctx.sandbox) {
      const w = await wrapForSandbox(def.command, ctx.cwd, ctx.sandbox);
      // A sensor that cannot run safely fails, even an optional one: it says nothing about the code.
      if (!w.ok) return { name, optional: false, ok: false, details: w.reason };
      command = w.command;
      env = commandEnv(process.env, ctx.envAllow);
      if (w.note) note = ` (${w.note})`;
    }
    const r = sh(command, ctx.cwd, def.timeoutSec, env);
    const passed = def.expect === "pass" ? r.code === 0 : r.code !== 0;
    const what = def.expect === "pass" ? "should pass" : "should fail (red phase: new tests must fail before code exists)";
    return {
      name, optional: def.optional, ok: passed,
      details: passed ? "" : `\`${def.command}\`${note} ${what} but exited ${r.code}${r.timedOut ? " (timed out)" : ""}.\n${tail(r.stdout + "\n" + r.stderr)}`,
    };
  }
  if (def.type === "pack") {
    const runner = ctx.packSensorRunners?.[def.name];
    if (!runner) {
      return { name, optional: def.optional ?? false, ok: false, details: `Pack sensor "${def.name}" is not registered by any enabled pack plugin.` };
    }
    const changed = changedFiles(ctx.cwd, ctx.baseRef).filter((f) => !f.path.startsWith(".agenticrig/"));
    const problems = await runner.run(def.options ?? {}, {
      cwd: ctx.cwd,
      issueKey: ctx.issueKey,
      baseRef: ctx.baseRef,
      changedFiles: changed,
      readAtBase: (p) => atBase(ctx.cwd, ctx.baseRef, p),
    });
    return { name, optional: def.optional ?? false, ok: problems.length === 0, details: problems.join("\n") };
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

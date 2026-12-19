import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Generic extension contract for vertical packs (e.g. HLS, Telco, Retail, FinServ).
 * Packs declare `"plugin": "dist/index.js"` in agenticrig-pack.json and export a PackPlugin
 * as `default` (or `plugin`). Core never imports any vertical module directly.
 */

export interface ContentValidator {
  /** Machine id referenced in PackManifest.contentValidators (e.g. "fhir-r4", "tmf-openapi"). */
  id: string;
  /** Human-readable label shown in delivery reports (e.g. "FHIR R4 validation"). */
  label: string;
  /** Guard denial category for metrics, audit logs and memory signatures. */
  category: string;
  /** Short explanation shown in delivery reports. */
  description: string;
  /**
   * Run before Write/Edit/MultiEdit on the file's full content before and after the change.
   * Return "" when valid or not applicable to this file; otherwise return an actionable error message.
   */
  validateDiff: (before: string, after: string, filePath: string) => string;
}

export interface PackSensorContext {
  cwd: string;
  issueKey: string;
  baseRef: string;
  /** Changed and untracked files since baseRef (excluding .agenticrig/). */
  changedFiles: { path: string; status: string }[];
  /** Read a file's content at baseRef, or "" when it did not exist then. */
  readAtBase: (path: string) => string;
}

export interface PackSensorRunner {
  /** Machine name referenced by a sensor definition with `{ type: "pack", name }`. */
  name: string;
  /** Human-readable label shown in delivery reports. */
  label?: string;
  /** Short explanation shown in delivery reports. */
  description?: string;
  /** Run after a stage finishes. Return actionable problem messages ([] means pass). */
  run: (options: Record<string, unknown>, ctx: PackSensorContext) => Promise<string[]>;
}

export interface DoctorReporter {
  ok: (msg: string) => void;
  warn: (msg: string) => void;
  fail: (msg: string) => void;
}

export interface PackCliCommand {
  name: string;
  summary: string;
  usage: string;
  run: (args: string[], flags: Record<string, string | boolean | string[] | undefined>) => Promise<number>;
}

export interface PackPlugin {
  /** Structural pre-write validators registered by this pack. */
  contentValidators?: ContentValidator[];
  /** Post-stage sensors registered by this pack. */
  sensors?: PackSensorRunner[];
  /** Optional `agenticrig doctor` pre-flight checks. */
  doctor?: (env: NodeJS.ProcessEnv, report: DoctorReporter) => Promise<void> | void;
  /** Optional pack CLI commands invoked via `agenticrig pack <pack> <command>`. */
  commands?: PackCliCommand[];
}

/**
 * Resolve a pack's plugin entry point. When running from TypeScript source (tsx) and a
 * matching `src/*.ts` file exists next to `dist/*.js`, prefer the TS source so edits take
 * effect without a separate build step.
 */
export function resolvePluginEntry(packDir: string, entry: string): string {
  const target = join(packDir, entry);
  const runningTs = import.meta.url.endsWith(".ts");
  if (runningTs && entry.startsWith("dist/") && entry.endsWith(".js")) {
    const tsCandidate = join(packDir, "src", entry.slice("dist/".length, -".js".length) + ".ts");
    if (existsSync(tsCandidate)) return tsCandidate;
  }
  if (!existsSync(target) && entry.endsWith(".js")) {
    const tsFallback = target.replace(/\.js$/, ".ts");
    if (existsSync(tsFallback)) return tsFallback;
  }
  return target;
}

/** Dynamically load a pack's code plugin (ESM). */
export async function loadPackPlugin(packDir: string, entry: string): Promise<PackPlugin> {
  const abs = resolvePluginEntry(packDir, entry);
  if (!existsSync(abs)) throw new Error(`Pack plugin entry not found: ${abs}`);
  const mod = (await import(pathToFileURL(abs).href)) as { default?: PackPlugin; plugin?: PackPlugin };
  const plugin = mod.default ?? mod.plugin;
  if (!plugin || typeof plugin !== "object") {
    throw new Error(`Pack plugin ${abs} must export a PackPlugin object as default (or named "plugin").`);
  }
  return plugin;
}

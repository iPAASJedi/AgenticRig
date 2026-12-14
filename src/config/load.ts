import { readFileSync, existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import { Config, RiskRule, SensorDef, StageId } from "./schema.js";

/** A pattern sensor contributed by a pack, e.g. the HLS pack's PHI detector. */
export const PatternSensor = z.object({
  name: z.string(),
  description: z.string(),
  /** JavaScript regular expressions (case-insensitive). */
  patterns: z.array(z.string()).min(1),
  /** Only files matching these globs are scanned. */
  fileGlobs: z.array(z.string()).default(["**/*"]),
  message: z.string(),
});
export type PatternSensor = z.infer<typeof PatternSensor>;

export const PackManifest = z.object({
  name: z.string(),
  description: z.string().default(""),
  patternSensors: z.array(PatternSensor).default([]),
  protectedPaths: z.array(z.string()).default([]),
  /** Risk rules added to the config's own rules, e.g. a compliance pack marking PHI work high risk. */
  riskRules: z.array(RiskRule).default([]),
  /** Structural validators run on file content before it is written, e.g. "fhir-r4". */
  contentValidators: z.array(z.enum(["fhir-r4"])).default([]),
  /** Sensor definitions the pack adds. A sensor of the same name in the config wins. */
  sensors: z.record(z.string(), SensorDef).default({}),
  /** Sensors the pack appends to stages, e.g. { "build": ["fhir-r4"] }. */
  stageSensors: z.partialRecord(StageId, z.array(z.string())).default({}),
  /** Planning rules the pack adds, e.g. NFR categories every epic must address. */
  planning: z.object({ requiredNfrCategories: z.array(z.string()).default([]) }).default({ requiredNfrCategories: [] }),
});
export type PackManifest = z.infer<typeof PackManifest>;

/** The harness install itself (two levels up from src/config or dist/config). */
export const HARNESS_ROOT = fileURLToPath(new URL("../..", import.meta.url));

export interface LoadedConfig {
  config: Config;
  /** Directory the config file lives in (a target repo, or the harness root). */
  root: string;
  /** Absolute paths of enabled packs. */
  packPaths: string[];
  packs: PackManifest[];
}

/** Replace ${a.b} references with values from the parsed config. */
function interpolate(value: unknown, ctx: Record<string, unknown>): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([\w.]+)\}/g, (_m, path: string) => {
      const v = path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), ctx);
      return v === undefined ? "" : String(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => interpolate(v, ctx));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v, ctx)]));
  }
  return value;
}

export function loadConfig(configPath: string): LoadedConfig {
  const abs = resolve(configPath);
  if (!existsSync(abs)) throw new Error(`Config not found: ${abs}`);
  const raw = parse(readFileSync(abs, "utf8")) as Record<string, unknown>;
  const config = Config.parse(interpolate(raw, raw));
  const root = dirname(abs);

  const packPaths: string[] = [];
  const packs: PackManifest[] = [];
  for (const p of config.packs) {
    const packDir = resolveAsset(root, p);
    const manifestPath = join(packDir, "agenticrig-pack.json");
    if (!existsSync(manifestPath)) throw new Error(`Pack manifest missing: ${manifestPath}`);
    packs.push(PackManifest.parse(JSON.parse(readFileSync(manifestPath, "utf8"))));
    packPaths.push(packDir);
  }
  // Packs may only raise risk: their "low" rules are ignored, and the highest matching rule wins.
  config.risk.rules.push(...packs.flatMap((p) => p.riskRules).filter((r) => r.tier !== "low"));
  for (const pack of packs) {
    for (const c of pack.planning.requiredNfrCategories) if (!config.planning.requiredNfrCategories.includes(c)) config.planning.requiredNfrCategories.push(c);
  }
  // Packs add sensors to stages; they never remove or redefine the config's own.
  for (const pack of packs) {
    for (const [name, def] of Object.entries(pack.sensors)) config.sensors[name] ??= def;
    for (const st of config.stages) {
      for (const name of pack.stageSensors[st.id] ?? []) if (!st.sensors.includes(name)) st.sensors.push(name);
    }
  }
  return { config, root, packPaths, packs };
}

/**
 * Prompts and packs are looked up next to the config first, then in the harness. A target
 * repo's config can therefore say "prompts/intake.md" or "packs/hls" and use the harness
 * defaults, or ship its own file at that path to override one.
 */
export function resolveAsset(configRoot: string, p: string): string {
  if (isAbsolute(p)) return p;
  const local = join(configRoot, p);
  return existsSync(local) ? local : join(HARNESS_ROOT, p);
}

/** Every protected path: from config plus every enabled pack. */
export function allProtectedPaths(lc: LoadedConfig): string[] {
  return [...lc.config.protectedPaths, ...lc.packs.flatMap((p) => p.protectedPaths)];
}

/** A stage's role prompt with the shared operating principles in front of it. */
export function rolePrompt(lc: LoadedConfig, path: string): string {
  const role = readFileSync(resolveAsset(lc.root, path), "utf8");
  const pre = lc.config.project.promptPreamble;
  const prePath = pre ? resolveAsset(lc.root, pre) : "";
  return prePath && existsSync(prePath) ? `${readFileSync(prePath, "utf8").trim()}\n\n---\n\n${role}` : role;
}

/** Content validators enabled by any pack. */
export const allContentValidators = (lc: LoadedConfig): string[] => [...new Set(lc.packs.flatMap((p) => p.contentValidators))];

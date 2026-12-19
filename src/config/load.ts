import { readFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import { loadPackPlugin, type ContentValidator, type PackPlugin, type PackSensorRunner } from "../packs/plugin.js";
import { Config, PlanStageId, RiskRule, SensorDef, StageId } from "./schema.js";

/** A pattern sensor contributed by a pack (e.g. regulated identifiers, compliance rules). */
export const PatternSensor = z.object({
  name: z.string(),
  description: z.string(),
  /** JavaScript regular expressions (case-insensitive). */
  patterns: z.array(z.string()).min(1),
  /** Only files matching these globs are scanned. */
  fileGlobs: z.array(z.string()).default(["**/*"]),
  message: z.string(),
  /** Also screen text sent to the model (work items, briefs, Jira tool results), not only files. */
  scanInputs: z.boolean().default(false),
});
export type PatternSensor = z.infer<typeof PatternSensor>;

export const PackManifest = z.object({
  name: z.string(),
  description: z.string().default(""),
  /** Optional relative path to a PackPlugin ESM entry point (e.g. "dist/index.js"). */
  plugin: z.string().optional(),
  patternSensors: z.array(PatternSensor).default([]),
  protectedPaths: z.array(z.string()).default([]),
  /** Paths agents may read but never write (guidance and pipeline configuration). */
  readOnlyPaths: z.array(z.string()).default([]),
  /** Risk rules added to the config's own rules, e.g. a compliance pack marking regulated work high risk. */
  riskRules: z.array(RiskRule).default([]),
  /** Structural validator ids registered by this pack's plugin, run on file content before it is written. */
  contentValidators: z.array(z.string()).default([]),
  /** Sensor definitions the pack adds. A sensor of the same name in the config wins. */
  sensors: z.record(z.string(), SensorDef).default({}),
  /** Sensors the pack appends to stages, e.g. { "build": ["my-validator"] }. */
  stageSensors: z.partialRecord(StageId, z.array(z.string())).default({}),
  /**
   * Skills the pack gives each stage, by stage id (delivery or planning); "*" means every stage.
   * Names are skill directories in this pack or another enabled pack.
   */
  stageSkills: z.record(z.string(), z.array(z.string())).default({}),
  /**
   * Controls the released software must keep in production. The delivery report lists them with
   * the check that covered each before release and what production must do.
   * checkedBy names sensors or pattern sensors, or "release-notes:<word>" for a release-notes section.
   */
  runtimeGuardrails: z.array(z.object({
    id: z.string(),
    control: z.string(),
    rule: z.string().optional(),
    checkedBy: z.array(z.string()).default([]),
    inProduction: z.string(),
  })).default([]),
  /** Planning rules the pack adds, e.g. NFR categories and domain standards every epic must address. */
  planning: z.object({
    requiredNfrCategories: z.array(z.string()).default([]),
    measurableStandards: z.array(z.string()).default([]),
  }).default({ requiredNfrCategories: [], measurableStandards: [] }),
});
export type PackManifest = z.infer<typeof PackManifest>;

/** The harness install itself (two levels up from src/config or dist/config). */
export const HARNESS_ROOT = fileURLToPath(new URL("../..", import.meta.url));

export interface LoadedPackPlugin {
  pack: string;
  dir: string;
  plugin: PackPlugin;
}

export interface LoadedConfig {
  config: Config;
  /** Directory the config file lives in (a target repo, or the harness root). */
  root: string;
  /** Absolute paths of enabled packs. */
  packPaths: string[];
  packs: PackManifest[];
  /** Loaded code plugins contributed by enabled packs. */
  plugins: LoadedPackPlugin[];
  /** Structural pre-write validators enabled by the loaded packs. */
  contentValidators: ContentValidator[];
  /** Custom post-stage sensors registered by the loaded packs, keyed by sensor name. */
  packSensors: Record<string, PackSensorRunner>;
  /** Every skill the enabled packs ship. */
  skills: SkillInfo[];
}

export interface SkillInfo {
  /** Directory name, e.g. gherkin-criteria. */
  name: string;
  /** Plugin-qualified name the SDK and the model use, e.g. agenticrig-core:gherkin-criteria. */
  qualified: string;
  pack: string;
  description: string;
}

const ALL_STAGES = new Set<string>([...StageId.options, ...PlanStageId.options]);

/** Skills shipped by one pack folder (a Claude Code plugin with skills/<name>/SKILL.md). */
function packSkills(packDir: string, packName: string): SkillInfo[] {
  const pluginJson = join(packDir, ".claude-plugin", "plugin.json");
  const plugin = existsSync(pluginJson) ? (JSON.parse(readFileSync(pluginJson, "utf8")) as { name?: string }).name ?? packName : packName;
  const dir = join(packDir, "skills");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "SKILL.md")))
    .map((d) => {
      const text = readFileSync(join(dir, d.name, "SKILL.md"), "utf8");
      const fm = text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
      const name = fm.match(/^name:\s*(.+)$/m)?.[1].trim() ?? d.name;
      if (name !== d.name) throw new Error(`Skill ${join(dir, d.name)}: frontmatter name "${name}" must match its directory name.`);
      return { name, qualified: `${plugin}:${name}`, pack: packName, description: fm.match(/^description:\s*(.+)$/m)?.[1].trim() ?? "" };
    });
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

export async function loadConfig(configPath: string): Promise<LoadedConfig> {
  const abs = resolve(configPath);
  if (!existsSync(abs)) throw new Error(`Config not found: ${abs}`);
  const raw = parse(readFileSync(abs, "utf8")) as Record<string, unknown>;
  const config = Config.parse(interpolate(raw, raw));
  const root = dirname(abs);

  const packPaths: string[] = [];
  const packs: PackManifest[] = [];
  const plugins: LoadedPackPlugin[] = [];
  const validatorRegistry = new Map<string, ContentValidator>();
  const packSensors: Record<string, PackSensorRunner> = {};

  for (const p of config.packs) {
    const packDir = resolveAsset(root, p);
    const manifestPath = join(packDir, "agenticrig-pack.json");
    if (!existsSync(manifestPath)) throw new Error(`Pack manifest missing: ${manifestPath}`);
    const manifest = PackManifest.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
    packs.push(manifest);
    packPaths.push(packDir);
    if (manifest.plugin) {
      const plugin = await loadPackPlugin(packDir, manifest.plugin);
      plugins.push({ pack: manifest.name, dir: packDir, plugin });
      for (const v of plugin.contentValidators ?? []) validatorRegistry.set(v.id, v);
      for (const s of plugin.sensors ?? []) packSensors[s.name] = s;
    }
  }

  // Validate every contentValidator id declared by enabled packs exists in a loaded plugin.
  const contentValidators: ContentValidator[] = [];
  const seenValidators = new Set<string>();
  for (const pk of packs) {
    for (const id of pk.contentValidators) {
      const impl = validatorRegistry.get(id);
      if (!impl) throw new Error(`Pack ${pk.name}: contentValidator "${id}" is not registered by any loaded pack plugin.`);
      if (!seenValidators.has(id)) {
        seenValidators.add(id);
        contentValidators.push(impl);
      }
    }
  }

  const skills = packs.flatMap((pk, i) => packSkills(packPaths[i], pk.name));
  // Every skill reference must exist, so a typo fails at load time instead of silently hiding guidance.
  const known = new Set(skills.flatMap((s) => [s.name, s.qualified]));
  const refs: [string, string][] = [
    ...packs.flatMap((pk) => Object.entries(pk.stageSkills).flatMap(([stage, names]) => {
      if (stage !== "*" && !ALL_STAGES.has(stage)) throw new Error(`Pack ${pk.name}: stageSkills has unknown stage "${stage}".`);
      return names.map((n): [string, string] => [n, `pack ${pk.name}, stage ${stage}`]);
    })),
    ...config.stages.flatMap((st) => st.skills.map((n): [string, string] => [n, `stage ${st.id}`])),
    ...Object.entries(config.planning.skills).flatMap(([st, names]) => (names ?? []).map((n): [string, string] => [n, `planning stage ${st}`])),
  ];
  for (const [n, where] of refs) if (!known.has(n)) throw new Error(`Unknown skill "${n}" (${where}). Enabled packs ship: ${skills.map((s) => s.name).join(", ") || "none"}.`);

  // Packs may only raise risk: their "low" rules are ignored, and the highest matching rule wins.
  config.risk.rules.push(...packs.flatMap((p) => p.riskRules).filter((r) => r.tier !== "low"));
  for (const pack of packs) {
    for (const c of pack.planning.requiredNfrCategories) if (!config.planning.requiredNfrCategories.includes(c)) config.planning.requiredNfrCategories.push(c);
    for (const s of pack.planning.measurableStandards) if (!config.planning.measurableStandards.includes(s)) config.planning.measurableStandards.push(s);
  }

  // Packs add sensors to stages; they never remove or redefine the config's own.
  for (const pack of packs) {
    for (const [name, def] of Object.entries(pack.sensors)) config.sensors[name] ??= def;
    for (const st of config.stages) {
      for (const name of pack.stageSensors[st.id] ?? []) if (!st.sensors.includes(name)) st.sensors.push(name);
    }
  }

  // Every pack sensor referenced by config.sensors must be registered by a loaded plugin.
  for (const [sensorId, def] of Object.entries(config.sensors)) {
    if (def.type === "pack" && !packSensors[def.name]) {
      throw new Error(`Sensor "${sensorId}" requires pack sensor "${def.name}", which is not registered by any enabled pack plugin.`);
    }
  }

  return { config, root, packPaths, packs, plugins, contentValidators, packSensors, skills };
}

/** Load one pack's manifest and optional code plugin by path or pack folder name (for `agenticrig pack <name> <cmd>`). */
export async function loadSinglePack(configRoot: string, packRef: string): Promise<{ dir: string; manifest: PackManifest; plugin?: PackPlugin }> {
  const candidates = isAbsolute(packRef) ? [packRef] : [resolveAsset(configRoot, packRef), resolveAsset(configRoot, join("packs", packRef))];
  const dir = candidates.find((d) => existsSync(join(d, "agenticrig-pack.json")));
  if (!dir) throw new Error(`Pack not found: ${packRef}`);
  const manifest = PackManifest.parse(JSON.parse(readFileSync(join(dir, "agenticrig-pack.json"), "utf8")));
  const plugin = manifest.plugin ? await loadPackPlugin(dir, manifest.plugin) : undefined;
  return { dir, manifest, plugin };
}

/**
 * Prompts and packs are looked up next to the config first, then in the harness. A target
 * repo's config can therefore say "prompts/intake.md" or "packs/core" and use the harness
 * defaults, or ship its own file at that path to override one.
 */
export function resolveAsset(configRoot: string, p: string): string {
  if (isAbsolute(p)) return p;
  const local = join(configRoot, p);
  return existsSync(local) ? local : join(HARNESS_ROOT, p);
}

/** Paths every agent may read but no agent may write: from config plus every enabled pack. */
export function allReadOnlyPaths(lc: LoadedConfig): string[] {
  return [...lc.config.guardrails.readOnlyPaths, ...lc.config.guardrails.additionalReadOnlyPaths, ...lc.packs.flatMap((p) => p.readOnlyPaths)];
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

/** The skills a stage's agent may load: from packs (for that stage and "*") plus the config's own. */
export function skillsFor(lc: LoadedConfig, stage: string): SkillInfo[] {
  const extra = lc.config.stages.find((s) => s.id === stage)?.skills ?? lc.config.planning.skills[stage as PlanStageId] ?? [];
  const names = [...lc.packs.flatMap((p) => [...(p.stageSkills["*"] ?? []), ...(p.stageSkills[stage] ?? [])]), ...extra];
  const out: SkillInfo[] = [];
  for (const n of names) {
    const s = lc.skills.find((x) => x.name === n || x.qualified === n);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/** Content validators enabled by any pack. */
export const allContentValidators = (lc: LoadedConfig): ContentValidator[] => lc.contentValidators;

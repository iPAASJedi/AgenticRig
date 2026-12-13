import { readFileSync, existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { Config } from "./schema.js";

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
});
export type PackManifest = z.infer<typeof PackManifest>;

export interface LoadedConfig {
  config: Config;
  /** Directory the config file lives in (the harness root). */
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
    const packDir = isAbsolute(p) ? p : join(root, p);
    const manifestPath = join(packDir, "agenticrig-pack.json");
    if (!existsSync(manifestPath)) throw new Error(`Pack manifest missing: ${manifestPath}`);
    packs.push(PackManifest.parse(JSON.parse(readFileSync(manifestPath, "utf8"))));
    packPaths.push(packDir);
  }
  return { config, root, packPaths, packs };
}

/** Every protected path: from config plus every enabled pack. */
export function allProtectedPaths(lc: LoadedConfig): string[] {
  return [...lc.config.protectedPaths, ...lc.packs.flatMap((p) => p.protectedPaths)];
}

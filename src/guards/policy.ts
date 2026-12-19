import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import picomatch from "picomatch";
import type { PatternSensor } from "../config/load.js";
import type { ContentValidator } from "../packs/plugin.js";
import { formatHits, scanText } from "../sensors/patterns.js";

/** What one stage's agent is allowed to touch. Built by the orchestrator per stage. */
export interface StagePolicy {
  stage: string;
  /** Root of the target repository; nothing outside it may be read or written. */
  cwd: string;
  writeScope: string[];
  /** Skills this stage may load (bare or plugin-qualified names). Undefined = no skill restriction. */
  skills?: string[];
  /** Paths this stage may read but never write, even inside its write scope (tests for the build stage; agent guidance for every stage). */
  denyWrite?: { globs: string[]; reason: string; category?: string }[];
  bashAllow: string[];
  protectedPaths: string[];
  /** Secret sensor plus pack pattern sensors. Applied to content before it is written. */
  contentSensors: PatternSensor[];
  /** Structural validators contributed by enabled packs, run on the whole file as it would be after the write. */
  contentValidators?: ContentValidator[];
}

export type Decision = { allow: true } | { allow: false; reason: string; category: string };

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const READ_TOOLS = new Set(["Read", "Grep", "Glob", "LS"]);

/** Commands no stage may run, whatever its allow-list says. */
const ALWAYS_DENIED = [
  /\bgit\s+(push|remote|config|reset\s+--hard|clean|commit|checkout|switch)\b/,
  /\b(curl|wget|ssh|scp|nc|ncat|telnet|ftp)\b/,
  /\bsudo\b/,
  /\brm\s+-[a-z]*r[a-z]*f?\b/,
  /\bchmod\s+(-R\s+)?777\b/,
  /\b(printenv|env)\b/,
];

/** Resolve symlinks up to the deepest existing ancestor so symlinks cannot escape cwd or bypass protectedPaths. */
function realPathOrAncestor(abs: string): string {
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(realPathOrAncestor(parent), abs.slice(parent.length).replace(/^[/\\]+/, ""));
  }
}

function toRepoRelative(cwd: string, p: string): string | null {
  const realCwd = existsSync(cwd) ? realpathSync(cwd) : resolve(cwd);
  const abs = isAbsolute(p) ? resolve(p) : resolve(realCwd, p);
  const realAbs = realPathOrAncestor(abs);
  const rel = relative(realCwd, realAbs);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel === "" ? "." : rel.split("\\").join("/");
}

function pathOf(input: Record<string, unknown>): string | undefined {
  for (const k of ["file_path", "notebook_path", "path"]) {
    if (typeof input[k] === "string") return input[k] as string;
  }
  return undefined;
}

/** The whole file as it would be after this Write/Edit/MultiEdit/NotebookEdit, or null if it cannot be worked out. */
function contentAfter(tool: string, input: Record<string, unknown>, abs: string): { before: string; after: string } | null {
  const before = existsSync(abs) ? readFileSync(abs, "utf8") : "";
  if (tool === "Write") return { before, after: String(input.content ?? "") };
  if (tool === "NotebookEdit") return { before, after: String(input.new_source ?? "") };
  const apply = (text: string, e: Record<string, unknown>) => {
    const from = String(e.old_string ?? ""), to = String(e.new_string ?? "");
    return e.replace_all ? text.split(from).join(to) : text.replace(from, () => to);
  };
  if (tool === "Edit") return { before, after: apply(before, input) };
  if (tool === "MultiEdit" && Array.isArray(input.edits)) return { before, after: (input.edits as Record<string, unknown>[]).reduce(apply, before) };
  return null;
}

/**
 * Lines introduced or modified by a write, preserving original line numbers.
 * Scanning resulting touched lines prevents smuggling a secret or sensitive value across two Edit calls
 * without failing on untouched legacy lines elsewhere in the file.
 */
function changedLinesText(before: string, after: string): string {
  if (!before) return after;
  const oldCounts = new Map<string, number>();
  for (const l of before.split("\n")) oldCounts.set(l, (oldCounts.get(l) ?? 0) + 1);
  return after
    .split("\n")
    .map((l) => {
      const n = oldCounts.get(l) ?? 0;
      if (n > 0) {
        oldCounts.set(l, n - 1);
        return "";
      }
      return l;
    })
    .join("\n");
}

const isProtected = (rel: string, protectedPaths: string[]) =>
  protectedPaths.length > 0 && picomatch.isMatch(rel, protectedPaths, { dot: true });

/** Whether a Glob/Grep pattern explicitly targets a protected path (e.g. ".env*" or ".agenticrig/**"). */
function patternTargetsProtected(pat: string, protectedPaths: string[]): boolean {
  const cleaned = pat.replace(/^\.?\//, "").trim();
  if (!cleaned || !protectedPaths.length) return false;
  if (isProtected(cleaned, protectedPaths)) return true;
  // Check concrete samples of the glob against protectedPaths (e.g. "**/.env*" -> ".env", ".env.x", ".envx").
  const stripped = cleaned.replace(/\*\*\//g, "");
  const samples = [stripped.replace(/\*/g, ""), stripped.replace(/\*/g, "x"), stripped.replace(/\*/g, ".x")]
    .filter((s) => s && s !== "x" && s !== ".x");
  return samples.some((s) => isProtected(s, protectedPaths));
}

/** Split a shell command into the simple commands it chains together. */
function segments(command: string): string[] {
  return command.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);
}

/** True when a command contains shell operators that bypass the allow-list (newlines, single &, redirects, substitutions). */
function hasDisallowedShellSyntax(command: string): boolean {
  if (/[\r\n]/.test(command)) return true;
  // Strip harmless stderr-to-stdout merge ("2>&1") before checking redirects and single '&'.
  const stripped = command.replace(/(?:^|\s)2>&1(?=\s|$|&&|\|\||;|\|)/g, " ");
  if (/`|\$\(|<\(|>\(|[<>]/.test(stripped)) return true;
  // Single '&' (background execution) is not allowed; only '&&' is permitted and checked segment by segment.
  if (/(^|[^&])&([^&]|$)/.test(stripped)) return true;
  return false;
}

/** Shared categorization for guard denials (used by reporting and agent memory). */
export function denialCategory(reason: string, explicitCategory?: string): string {
  if (explicitCategory) return explicitCategory;
  if (/Skill .*not enabled|full skill name/i.test(reason)) return "skill allow-list";
  if (/tests are owned by the test stage/i.test(reason)) return "test ownership";
  if (/agent guidance and pipeline configuration/i.test(reason)) return "read-only guidance";
  if (/protected path|outside the repository|leaves the repository/i.test(reason)) return "protected or outside paths";
  if (/write scope|is read-only/i.test(reason)) return "write scope";
  if (/Write blocked before it happened/i.test(reason)) return "sensitive content in a write";
  if (/not on the .* stage's tool list/i.test(reason)) return "tool list";
  if (/allow-list|shell commands|Command substitution|blocked by harness policy/i.test(reason)) return "command allow-list";
  const m = reason.match(/^Write blocked \[([^\]]+)\]/);
  if (m) return m[1];
  return "other";
}

/**
 * The guide that runs before every tool call. Pure function, so it is unit-tested
 * directly; the PreToolUse hook is a thin wrapper around it.
 */
export function evaluateToolCall(tool: string, input: Record<string, unknown>, policy: StagePolicy): Decision {
  if (tool === "Skill" && policy.skills) {
    const asked = String(input.skill ?? "").replace(/^\//, "");
    if (policy.skills.includes(asked)) return { allow: true };
    // Bare names are refused even when they match: another installed plugin may ship a skill with the same name.
    const meant = policy.skills.find((s) => s.split(":").pop() === asked);
    return {
      allow: false,
      category: "skill allow-list",
      reason: meant ? `Use the full skill name "${meant}".` : `Skill "${asked}" is not enabled for stage "${policy.stage}". Enabled: ${policy.skills.join(", ") || "none"}.`,
    };
  }
  if (tool === "Bash") {
    const command = String(input.command ?? "");
    if (policy.bashAllow.length === 0) return { allow: false, category: "command allow-list", reason: `Stage "${policy.stage}" may not run shell commands.` };
    if (hasDisallowedShellSyntax(command)) {
      return { allow: false, category: "command allow-list", reason: "Command substitution, newlines, backgrounding and redirection are not allowed. Run the plain command." };
    }
    for (const re of ALWAYS_DENIED) {
      if (re.test(command)) return { allow: false, category: "command allow-list", reason: `Command blocked by harness policy (${re.source}).` };
    }
    for (const seg of segments(command)) {
      // Agents often prefix "cd <repo> &&". Changing into a folder inside the repository is harmless; anything else is not.
      const cd = seg.match(/^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))$/);
      if (cd) {
        const dir = cd[1] ?? cd[2] ?? cd[3];
        if (!dir.startsWith("~") && !dir.includes("$") && toRepoRelative(policy.cwd, dir) !== null) continue;
        return { allow: false, category: "protected or outside paths", reason: `"${seg}" leaves the repository. Commands already run in ${policy.cwd}.` };
      }
      // Trimming output after a pipe ("npm test | tail -40") is harmless when no file is named.
      if (/^(tail|head)(\s+(-n\s*)?-?\d+)?$/.test(seg)) continue;
      if (!policy.bashAllow.some((prefix) => seg === prefix || seg.startsWith(prefix + " "))) {
        return { allow: false, category: "command allow-list", reason: `"${seg}" is not on this stage's command allow-list: ${policy.bashAllow.join(", ")}.` };
      }
    }
    return { allow: true };
  }

  if (WRITE_TOOLS.has(tool) || READ_TOOLS.has(tool)) {
    const p = pathOf(input);
    if (p !== undefined) {
      const rel = toRepoRelative(policy.cwd, p);
      if (rel === null) return { allow: false, category: "protected or outside paths", reason: `${p} is outside the repository. Work only inside ${policy.cwd}.` };
      if (isProtected(rel, policy.protectedPaths)) {
        return { allow: false, category: "protected or outside paths", reason: `${rel} is a protected path (harness config, secrets or VCS internals).` };
      }
      if (WRITE_TOOLS.has(tool)) {
        if (policy.writeScope.length === 0) return { allow: false, category: "write scope", reason: `Stage "${policy.stage}" is read-only.` };
        for (const d of policy.denyWrite ?? []) {
          if (d.globs.length && picomatch.isMatch(rel, d.globs, { dot: true })) {
            return { allow: false, category: d.category ?? denialCategory(d.reason), reason: `${rel}: ${d.reason}` };
          }
        }
        if (!picomatch.isMatch(rel, policy.writeScope, { dot: true })) {
          return {
            allow: false,
            category: "write scope",
            reason: `${rel} is outside this stage's write scope (${policy.writeScope.join(", ")}). Stay within the agreed file plan or ask a question.`,
          };
        }
        const abs = resolve(policy.cwd, rel);
        const c = contentAfter(tool, input, abs);
        const textToScan = c ? changedLinesText(c.before, c.after) : "";
        const hits = scanText(textToScan, rel, policy.contentSensors);
        if (hits.length) return { allow: false, category: "sensitive content in a write", reason: `Write blocked before it happened:\n${formatHits(hits, rel)}` };
        for (const validator of policy.contentValidators ?? []) {
          const found = c ? validator.validateDiff(c.before, c.after, rel) : "";
          if (found) return { allow: false, category: validator.category, reason: found };
        }
      }
    }
    if (tool === "Glob" || tool === "Grep") {
      for (const k of ["glob", "pattern"]) {
        if (typeof input[k] === "string" && patternTargetsProtected(input[k] as string, policy.protectedPaths)) {
          return { allow: false, category: "protected or outside paths", reason: `${input[k]} targets a protected path (harness config, secrets or VCS internals).` };
        }
      }
    }
  }
  return { allow: true };
}

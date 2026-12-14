import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import picomatch from "picomatch";
import type { PatternSensor } from "../config/load.js";
import { formatHits, scanText } from "../sensors/patterns.js";
import { newIssues } from "../fhir/validate.js";

/** What one stage's agent is allowed to touch. Built by the orchestrator per stage. */
export interface StagePolicy {
  stage: string;
  /** Root of the target repository; nothing outside it may be read or written. */
  cwd: string;
  writeScope: string[];
  /** Skills this stage may load (bare or plugin-qualified names). Undefined = no skill restriction. */
  skills?: string[];
  /** Paths this stage may read but never write, even inside its write scope (tests for the build stage; agent guidance for every stage). */
  denyWrite?: { globs: string[]; reason: string }[];
  bashAllow: string[];
  protectedPaths: string[];
  /** Secret sensor plus pack pattern sensors (e.g. PHI). Applied to content before it is written. */
  contentSensors: PatternSensor[];
  /** Structural validators from packs, run on the whole file as it would be after the write. */
  contentValidators?: string[];
}

export type Decision = { allow: true } | { allow: false; reason: string };

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const READ_TOOLS = new Set(["Read", "Grep", "Glob", "LS"]);

/** Commands no stage may run, whatever its allow-list says. */
const ALWAYS_DENIED = [
  /\bgit\s+(push|remote|config|reset\s+--hard|clean)\b/,
  /\b(curl|wget|ssh|scp|nc|ncat|telnet|ftp)\b/,
  /\bsudo\b/,
  /\brm\s+-[a-z]*r[a-z]*f?\b/,
  /\bchmod\s+(-R\s+)?777\b/,
  /\b(printenv|env)\b\s*$/,
];

function toRepoRelative(cwd: string, p: string): string | null {
  const abs = isAbsolute(p) ? p : resolve(cwd, p);
  const rel = relative(cwd, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel === "" ? "." : rel.split("\\").join("/");
}

function pathOf(input: Record<string, unknown>): string | undefined {
  for (const k of ["file_path", "notebook_path", "path"]) {
    if (typeof input[k] === "string") return input[k] as string;
  }
  return undefined;
}

function contentOf(tool: string, input: Record<string, unknown>): string {
  if (tool === "Write") return String(input.content ?? "");
  if (tool === "Edit") return String(input.new_string ?? "");
  if (tool === "MultiEdit" && Array.isArray(input.edits)) {
    return (input.edits as Record<string, unknown>[]).map((e) => String(e.new_string ?? "")).join("\n");
  }
  if (tool === "NotebookEdit") return String(input.new_source ?? "");
  return "";
}

/** The whole file as it would be after this Write/Edit/MultiEdit, or null if it cannot be worked out. */
function contentAfter(tool: string, input: Record<string, unknown>, abs: string): { before: string; after: string } | null {
  const before = existsSync(abs) ? readFileSync(abs, "utf8") : "";
  if (tool === "Write") return { before, after: String(input.content ?? "") };
  const apply = (text: string, e: Record<string, unknown>) => {
    const from = String(e.old_string ?? ""), to = String(e.new_string ?? "");
    return e.replace_all ? text.split(from).join(to) : text.replace(from, () => to);
  };
  if (tool === "Edit") return { before, after: apply(before, input) };
  if (tool === "MultiEdit" && Array.isArray(input.edits)) return { before, after: (input.edits as Record<string, unknown>[]).reduce(apply, before) };
  return null;
}

const isProtected = (rel: string, protectedPaths: string[]) =>
  protectedPaths.length > 0 && picomatch.isMatch(rel, protectedPaths, { dot: true });

/** Split a shell command into the simple commands it chains together. */
function segments(command: string): string[] {
  return command.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);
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
    return { allow: false, reason: meant ? `Use the full skill name "${meant}".` : `Skill "${asked}" is not enabled for stage "${policy.stage}". Enabled: ${policy.skills.join(", ") || "none"}.` };
  }
  if (tool === "Bash") {
    const command = String(input.command ?? "");
    if (policy.bashAllow.length === 0) return { allow: false, reason: `Stage "${policy.stage}" may not run shell commands.` };
    if (/`|\$\(|>\s*[^&]|<\(/.test(command)) {
      return { allow: false, reason: "Command substitution and output redirection are not allowed. Run the plain command." };
    }
    for (const re of ALWAYS_DENIED) {
      if (re.test(command)) return { allow: false, reason: `Command blocked by harness policy (${re.source}).` };
    }
    for (const seg of segments(command)) {
      // Agents often prefix "cd <repo> &&". Changing into a folder inside the repository is harmless; anything else is not.
      const cd = seg.match(/^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))$/);
      if (cd) {
        const dir = cd[1] ?? cd[2] ?? cd[3];
        if (!dir.startsWith("~") && !dir.includes("$") && toRepoRelative(policy.cwd, dir) !== null) continue;
        return { allow: false, reason: `"${seg}" leaves the repository. Commands already run in ${policy.cwd}.` };
      }
      // Trimming output after a pipe ("npm test | tail -40") is harmless when no file is named.
      if (/^(tail|head)(\s+(-n\s*)?-?\d+)?$/.test(seg)) continue;
      if (!policy.bashAllow.some((prefix) => seg === prefix || seg.startsWith(prefix + " "))) {
        return { allow: false, reason: `"${seg}" is not on this stage's command allow-list: ${policy.bashAllow.join(", ")}.` };
      }
    }
    return { allow: true };
  }

  if (WRITE_TOOLS.has(tool) || READ_TOOLS.has(tool)) {
    const p = pathOf(input);
    if (p !== undefined) {
      const rel = toRepoRelative(policy.cwd, p);
      if (rel === null) return { allow: false, reason: `${p} is outside the repository. Work only inside ${policy.cwd}.` };
      if (isProtected(rel, policy.protectedPaths)) {
        return { allow: false, reason: `${rel} is a protected path (harness config, secrets or VCS internals).` };
      }
      if (WRITE_TOOLS.has(tool)) {
        if (policy.writeScope.length === 0) return { allow: false, reason: `Stage "${policy.stage}" is read-only.` };
        for (const d of policy.denyWrite ?? []) if (d.globs.length && picomatch.isMatch(rel, d.globs, { dot: true })) return { allow: false, reason: `${rel}: ${d.reason}` };
        if (!picomatch.isMatch(rel, policy.writeScope, { dot: true })) {
          return {
            allow: false,
            reason: `${rel} is outside this stage's write scope (${policy.writeScope.join(", ")}). Stay within the agreed file plan or ask a question.`,
          };
        }
        const hits = scanText(contentOf(tool, input), rel, policy.contentSensors);
        if (hits.length) return { allow: false, reason: `Write blocked before it happened:\n${formatHits(hits, rel)}` };
        if (policy.contentValidators?.includes("fhir-r4")) {
          const c = contentAfter(tool, input, resolve(policy.cwd, rel));
          const found = c ? newIssues(c.before, c.after, rel) : "";
          if (found) return { allow: false, reason: `Write blocked: the file would not be valid FHIR R4 JSON.\n${found}\nFix these and write the file again. Existing problems in the file are not counted; only new ones block.` };
        }
      }
    }
  }
  return { allow: true };
}

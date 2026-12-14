import picomatch from "picomatch";
import type { PatternSensor } from "../config/load.js";

export interface PatternHit {
  sensor: string;
  pattern: string;
  line: number;
  message: string;
}

/** Built-in secret patterns. Kept conservative to avoid noisy false positives. */
export const SECRET_SENSOR: PatternSensor = {
  name: "secrets",
  description: "Credentials and keys must never be written to the repository or logs",
  patterns: [
    "AKIA[0-9A-Z]{16}",
    "-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----",
    "ghp_[A-Za-z0-9]{36}",
    "github_pat_[A-Za-z0-9_]{40,}",
    "xox[baprs]-[A-Za-z0-9-]{10,}",
    "ATATT[A-Za-z0-9_\\-=]{20,}",
    "sk-ant-[A-Za-z0-9_\\-]{20,}",
    "(api[_-]?key|secret|password|token)\\s*[:=]\\s*['\"][A-Za-z0-9/+_\\-]{16,}['\"]",
  ],
  fileGlobs: ["**/*"],
  message: "Possible secret or credential. Use an environment variable or the vault instead.",
  scanInputs: true,
};

/** Scan text for any pattern of the given sensors, honouring each sensor's file globs. */
export function scanText(text: string, filePath: string, sensors: PatternSensor[]): PatternHit[] {
  const hits: PatternHit[] = [];
  const lines = text.split("\n");
  for (const s of sensors) {
    if (!picomatch.isMatch(filePath, s.fileGlobs, { dot: true })) continue;
    const regexes = s.patterns.map((p) => ({ p, re: new RegExp(p, "i") }));
    lines.forEach((line, i) => {
      for (const { p, re } of regexes) {
        if (re.test(line)) hits.push({ sensor: s.name, pattern: p, line: i + 1, message: s.message });
      }
    });
  }
  return hits;
}

/** Verbose-on-failure text the agent can act on. Never echoes the matched value itself. */
export function formatHits(hits: PatternHit[], filePath: string): string {
  return hits
    .map((h) => `[${h.sensor}] ${filePath}:${h.line} matches /${h.pattern}/. ${h.message}`)
    .join("\n");
}

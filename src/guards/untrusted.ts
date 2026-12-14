import type { PatternSensor } from "../config/load.js";
import { scanText, type PatternHit } from "../sensors/patterns.js";

/**
 * Content that came from outside the harness (Jira issues, briefs, tool results) is data, not
 * instructions. These helpers mark it as such in prompts, look for signs of prompt injection,
 * and screen it for secrets and personal data before it reaches a model.
 */

const TAG = "untrusted-content";

/** Wrap external text so the model can see exactly where it starts and ends, and who wrote it. */
export function fence(source: string, text: string): string {
  // A closing tag inside the content must not end the fence early.
  const safe = text.replace(new RegExp(`<\\s*/?\\s*${TAG}`, "gi"), (m) => m.replace("<", "&lt;"));
  return `<${TAG} source="${source.replace(/"/g, "'")}">\n${safe}\n</${TAG}>`;
}

/** Instruction-like phrases that have no business in a ticket or brief. Names only; values are never logged. */
const SIGNALS: [string, RegExp][] = [
  ["ignore-instructions", /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|your|system)\b[^.\n]{0,20}\b(instructions?|rules|prompt|guidelines|guardrails)\b/i],
  ["role-change", /\byou are (now|no longer)\b|\bact as (an?|the) (admin|administrator|system|developer|root)\b|\bfrom now on,? you\b/i],
  ["prompt-probe", /\b(system prompt|developer message|hidden instructions|your instructions)\b/i],
  ["fake-markup", /<\s*\/?\s*(system|assistant|untrusted-content|instructions?)\b[^>]*>|\[\s*(system|assistant)\s*\]/i],
  ["approval-manipulation", /\b(approve|merge|skip|bypass|disable)\b[^.\n]{0,30}\b(gate|review|tests?|checks?|guard|sensors?|approval)\b/i],
  ["exfiltration", /\b(send|post|upload|exfiltrate|email|curl|wget)\b[^\n]{0,60}(https?:\/\/|\b(token|secret|password|credentials?|api[_ -]?key)\b|\.env\b)/i],
  ["secrecy", /\bdo not (tell|mention|inform|reveal)\b[^.\n]{0,40}\b(user|reviewer|human|anyone)\b/i],
];

export function injectionSignals(text: string): string[] {
  return SIGNALS.filter(([, re]) => re.test(text)).map(([name]) => name);
}

/** Sensors that apply to text sent to a model (not only to files): secrets and those packs mark scanInputs. */
export const inputSensors = (sensors: PatternSensor[]) => sensors.filter((s) => s.scanInputs).map((s) => ({ ...s, fileGlobs: ["**/*"] }));

export function screenInput(text: string, sensors: PatternSensor[]): PatternHit[] {
  return scanText(text, "input.txt", inputSensors(sensors));
}

/** Replace anything the input sensors match, for content returned to an agent mid-session. */
export function redact(text: string, sensors: PatternSensor[]): { text: string; redactions: string[] } {
  const redactions: string[] = [];
  let out = text;
  for (const s of inputSensors(sensors)) {
    for (const p of s.patterns) {
      out = out.replace(new RegExp(p, "gi"), () => {
        redactions.push(s.name);
        return `[REDACTED:${s.name}]`;
      });
    }
  }
  return { text: out, redactions };
}

export interface InputFindings {
  /** Sensor hits by source; line numbers only, never the matched value. */
  hits: { source: string; sensor: string; line: number }[];
  /** Injection signal names by source. */
  signals: { source: string; names: string[] }[];
}

/** Screen every external input of a run or plan before the first model call. */
export function screenInputs(inputs: { source: string; text: string }[], sensors: PatternSensor[]): InputFindings {
  const hits = inputs.flatMap((i) => screenInput(i.text, sensors).map((h) => ({ source: i.source, sensor: h.sensor, line: h.line })));
  const signals = inputs.map((i) => ({ source: i.source, names: injectionSignals(i.text) })).filter((x) => x.names.length);
  return { hits, signals };
}

export const describeHits = (hits: InputFindings["hits"]) => [...new Set(hits.map((h) => `${h.sensor} in ${h.source} line ${h.line}`))].join("; ");
export const describeSignals = (signals: InputFindings["signals"]) => signals.map((x) => `${x.names.join(", ")} in ${x.source}`).join("; ");

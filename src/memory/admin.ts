import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryConfig } from "../config/schema.js";
import type { PatternSensor } from "../config/load.js";
import { AuditLog } from "../evidence/audit.js";
import { screenInput } from "../guards/untrusted.js";
import { cleanTmp, loadLessons, type LessonState } from "./lessons.js";
import { reflectionState } from "./reflect.js";
import { memorySection, type MemorySnapshot } from "./retrieve.js";
import { memoryAuditPath, memoryIsOff, MemoryStore } from "./store.js";

/** Operator views of memory: verify, explain, show and the running metrics. Read-only except for removing stray .tmp files. */

interface Rec { type: string; at: string; [k: string]: unknown }

const readJsonl = (p: string): Rec[] => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Rec) : []);

function runAudits(repo: string): { key: string; path: string }[] {
  const out: { key: string; path: string }[] = [];
  for (const kind of ["runs", "plans"] as const) {
    const d = join(repo, ".agenticrig", kind);
    if (!existsSync(d)) continue;
    for (const key of readdirSync(d)) {
      const path = join(d, key, "audit.jsonl");
      if (existsSync(path)) out.push({ key: kind === "plans" ? `plan:${key}` : key, path });
    }
  }
  return out;
}

export interface VerifyReport { ok: boolean; lines: string[]; flagged: { id: string; sensor: string }[] }

/**
 * agenticrig memory verify (and verify-audit --memory): segment chains, the memory audit chain, lesson
 * files against their audited hashes, every memory.write in run audit logs against the store, and a
 * rescan of every stored detail with the current sensors (a new pack may know a new identifier format).
 */
export function verifyMemory(repo: string, sensors: PatternSensor[]): VerifyReport {
  const lines: string[] = [];
  let ok = true;
  const store = new MemoryStore(repo);
  const seg = store.verify();
  if (seg.ok) lines.push(`ok    episode segments: ${store.segments().length} file(s), ${seg.records} record(s), chains intact`);
  else { ok = false; lines.push(...seg.problems.map((p) => `FAIL  ${p}`)); }
  const ma = AuditLog.verify(memoryAuditPath(repo));
  if (ma.ok) lines.push(`ok    memory audit log: ${ma.records} record(s), chain intact`);
  else { ok = false; lines.push(`FAIL  memory audit log: chain broken at record ${ma.brokenAt}`); }
  const { lessons, problems } = loadLessons(repo);
  if (problems.length) { ok = false; lines.push(...problems.map((p) => `FAIL  lesson ${p}`)); }
  else lines.push(`ok    lessons: ${lessons.length} file(s), each matches its last audited hash`);
  const tmp = cleanTmp(repo);
  if (tmp.length) lines.push(`warn  removed ${tmp.length} leftover .tmp file(s) from interrupted lesson writes`);
  const { live, purged } = store.knownIds();
  const retiredSegments = new Set<string>();
  for (const r of readJsonl(memoryAuditPath(repo))) {
    if (r.type === "memory.retention" && Array.isArray(r.removed)) for (const segFile of r.removed) retiredSegments.add(String(segFile));
  }
  let writes = 0;
  let retiredCount = 0;
  const missing: string[] = [];
  for (const { key, path } of runAudits(repo)) {
    const auditRecs = readJsonl(path);
    for (const r of auditRecs) {
      if (r.type === "memory.retention" && Array.isArray(r.removed)) for (const segFile of r.removed) retiredSegments.add(String(segFile));
    }
    for (const r of auditRecs.filter((x) => x.type === "memory.write")) {
      writes++;
      const id = String(r.id);
      if (live.has(id) || purged.has(id)) continue;
      const segFile = typeof r.at === "string" ? `${r.at.slice(0, 7)}.jsonl` : "";
      if (segFile && retiredSegments.has(segFile)) { retiredCount++; continue; }
      missing.push(`${key}: ${id}`);
    }
  }
  if (missing.length) { ok = false; lines.push(`FAIL  ${missing.length} memory.write record(s) have no episode in the store (deleted outside purge?): ${missing.slice(0, 5).join("; ")}`); }
  else lines.push(`ok    run audit logs: ${writes} memory.write record(s), all in the store, purged with a tombstone${retiredCount ? `, or expired via retention (${retiredCount})` : ""}`);
  const flaggedEpisodes = store.allEpisodes().flatMap((e) => screenInput(`${e.signature}\n${e.detail}`, sensors).map((h) => ({ id: e.id, sensor: h.sensor })));
  const flaggedLessons = lessons.flatMap(({ lesson: l }) => screenInput(`${l.statement}\n${l.suggestedChange}`, sensors).map((h) => ({ id: l.id, sensor: h.sensor })));
  const flagged = [...flaggedEpisodes, ...flaggedLessons];
  if (flagged.length) { ok = false; lines.push(`FAIL  rescan: ${flagged.length} stored memory record(s) match a sensor now (${[...new Set(flagged.map((f) => f.sensor))].join(", ")}). Remove them with agenticrig memory purge --run <id> | --signature <sig> | --lesson <ID>.`); }
  else lines.push("ok    rescan: no stored episode or lesson matches the current sensors");
  return { ok, lines, flagged };
}

/**
 * agenticrig explain KEY --stage S: rebuild the memory sections that stage was shown, from the run's
 * snapshot and the recorded scope, and say whether they match what was recorded.
 */
export function explainStage(repo: string, issueKey: string, stage: string, cfg: MemoryConfig, sensors: PatternSensor[]): string {
  const runAuditPath = join(repo, ".agenticrig", "runs", issueKey, "audit.jsonl");
  const planAuditPath = join(repo, ".agenticrig", "plans", issueKey, "audit.jsonl");
  const auditPath = existsSync(runAuditPath) && readJsonl(runAuditPath).some((r) => r.type === "memory.read" && r.stage === stage)
    ? runAuditPath
    : existsSync(planAuditPath) ? planAuditPath : runAuditPath;
  const audit = readJsonl(auditPath);
  const reads = audit.filter((r) => r.type === "memory.read" && r.stage === stage);
  if (!reads.length) return `No memory was shown to the ${stage} stage of ${issueKey} (memory off, or the stage has not run with memory on).`;
  const read = reads[reads.length - 1];
  const snap = [...audit].reverse().find((r) => r.type === "memory.snapshot" && r.at <= read.at) as unknown as MemorySnapshot | undefined;
  if (!snap) return `The ${stage} stage read memory, but the run has no snapshot record.`;
  const scope = (read.scope as string[]) ?? [];
  const rebuilt = memorySection(repo, stage, { ...snap, at: String(read.snapshotAt ?? snap.at) }, cfg, scope, sensors);
  const store = new MemoryStore(repo);
  const eps = new Map(store.allEpisodes().map((e) => [e.id, e]));
  const pitfalls = (read.pitfalls as { signature: string; examples: string[] }[]) ?? [];
  const same = rebuilt.sectionHash === read.sectionHash;
  return [
    `Memory shown to ${issueKey} ${stage} at ${read.at.slice(0, 16).replace("T", " ")} UTC (snapshot ${String(read.snapshot).slice(0, 12)}, ${read.tokens} tokens of ${read.promptTokens ?? "?"} in the task).`,
    same ? "Rebuilt from the snapshot and the store: identical to what the stage saw." : "Rebuilt from the snapshot and the store: DIFFERENT from what the stage saw (episodes purged or lessons retired since).",
    `Lessons: ${((read.lessons as string[]) ?? []).join(", ") || "none"}`,
    "Pitfalls and the runs they came from:",
    ...(pitfalls.length ? pitfalls.map((p) => `  ${p.signature}: ${p.examples.map((id) => { const e = eps.get(id); return e ? `${e.issueKey} ${e.runId}` : `${id} (purged)`; }).join("; ")}`) : ["  none"]),
    "",
    rebuilt.text || "(empty)",
  ].join("\n");
}

export interface MemoryMetrics {
  pitfallsPushed: number;
  pitfallsRecurred: number;
  recurrenceRatePct?: number;
  pitfallHitRatePct?: number;
  lessonsProposed: number;
  lessonsApproved: number;
  lessonsRejected: number;
  lessonAcceptanceRatePct?: number;
  lessonsPromotedIn30Days: number;
  promotionRatePct?: number;
  memoryTokens: number;
  promptTokens: number;
  memoryTokenSharePct?: number;
}

const pct = (a: number, b: number) => (b ? (100 * a) / b : undefined);

/** The five running metrics over a window (default: all time), from run audit logs, the store and the memory audit log. */
export function memoryMetrics(repo: string, sinceIso = "0000"): MemoryMetrics {
  const eps = new MemoryStore(repo).allEpisodes();
  let pushed = 0, recurred = 0, memTok = 0, promptTok = 0;
  for (const { path } of runAudits(repo)) {
    for (const r of readJsonl(path).filter((x) => x.type === "memory.read" && x.at >= sinceIso)) {
      memTok += Number(r.tokens ?? 0);
      promptTok += Number(r.promptTokens ?? 0);
      for (const p of (r.pitfalls as { signature: string }[]) ?? []) {
        pushed++;
        if (eps.some((e) => e.runId === r.runId && e.stage === r.stage && e.signature === p.signature && e.at > r.at)) recurred++;
      }
    }
  }
  const mem = readJsonl(memoryAuditPath(repo)).filter((r) => r.type === "memory.lesson" && r.at >= sinceIso);
  const changes = (c: LessonState) => new Set(mem.filter((r) => r.change === c).map((r) => String(r.id)));
  const proposed = changes("proposed"), approved = changes("active"), rejected = changes("rejected");
  const activatedAt = new Map(mem.filter((r) => r.change === "active").map((r) => [String(r.id), r.at]));
  const promoted = mem.filter((r) => r.state === "promoted" && activatedAt.has(String(r.id)) && new Date(r.at).getTime() - new Date(activatedAt.get(String(r.id))!).getTime() <= 30 * 86_400_000);
  return {
    pitfallsPushed: pushed, pitfallsRecurred: recurred, recurrenceRatePct: pct(recurred, pushed), pitfallHitRatePct: pushed ? 100 - pct(recurred, pushed)! : undefined,
    lessonsProposed: proposed.size, lessonsApproved: approved.size, lessonsRejected: rejected.size, lessonAcceptanceRatePct: pct(approved.size, proposed.size),
    lessonsPromotedIn30Days: new Set(promoted.map((r) => String(r.id))).size, promotionRatePct: pct(new Set(promoted.map((r) => String(r.id))).size, approved.size),
    memoryTokens: memTok, promptTokens: promptTok, memoryTokenSharePct: pct(memTok, promptTok),
  };
}

const p0 = (n?: number) => (n === undefined ? "n/a" : `${Math.round(n)}%`);

/** agenticrig memory show: what is stored, lessons by state, the last reflection and the metrics. */
export function memoryShow(repo: string, cfg: MemoryConfig): string {
  const store = new MemoryStore(repo);
  const idx = store.index();
  const sigs = Object.values(idx.signatures).sort((a, b) => b.count - a.count);
  const { lessons } = loadLessons(repo);
  const byState = new Map<string, string[]>();
  for (const { lesson: l } of lessons) byState.set(l.state, [...(byState.get(l.state) ?? []), l.id]);
  const rs = reflectionState(repo);
  const m = memoryMetrics(repo);
  return [
    `Memory for ${repo}: ${cfg.enabled ? (memoryIsOff(repo) ? "enabled but switched OFF (agenticrig memory on)" : "enabled") : "not enabled (memory.enabled: false)"}; recording ${cfg.record ? "on" : "off"}.`,
    `Episodes: ${sigs.reduce((n, s) => n + s.count, 0)} in ${sigs.length} signature(s), ${store.segments().length} segment file(s), kept ${cfg.episodes.retentionDays} days.`,
    ...sigs.slice(0, 10).map((s) => `  ${String(s.count).padStart(3)}x ${s.signature} (last ${s.lastSeen.slice(0, 10)}, ${s.lastResolution?.kind ?? "unresolved"})`),
    `Lessons: ${[...byState].map(([st, ids]) => `${st} ${ids.join(", ")}`).join("; ") || "none"}.`,
    `Reflection: ${rs.lastAt ? `last ${rs.lastAt.slice(0, 16).replace("T", " ")} UTC ($${(rs.lastCostUsd ?? 0).toFixed(2)})` : "never run"}; ${rs.runsSince ?? 0} run(s) since; automatic after ${cfg.reflection.afterRuns || "never"} run(s); schedule for CI: "${cfg.reflection.schedule}".`,
    `Metrics: pitfalls shown ${m.pitfallsPushed}, recurred ${m.pitfallsRecurred} (recurrence ${p0(m.recurrenceRatePct)}, hit rate ${p0(m.pitfallHitRatePct)}); lessons proposed ${m.lessonsProposed}, approved ${m.lessonsApproved} (acceptance ${p0(m.lessonAcceptanceRatePct)}), promoted within 30 days ${m.lessonsPromotedIn30Days} (${p0(m.promotionRatePct)}); memory ${m.memoryTokens} of ${m.promptTokens} task tokens (${p0(m.memoryTokenSharePct)}).`,
  ].join("\n");
}

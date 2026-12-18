import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LessonTarget, MemoryConfig, RiskTier } from "../config/schema.js";
import { lessonsDir, memoryAudit, memoryAuditPath, sha256 } from "./store.js";

/**
 * Derived memory: lessons distilled from repeated episodes. One JSON file per lesson under
 * .agenticrig/memory/lessons/ (AGNTRIG-121, MEM-57 to MEM-63). A lesson reaches agents only in the
 * active state, after a named person approves it, and only while its file matches its audited hash.
 */

export type LessonState = "proposed" | "active" | "promoted" | "rejected" | "expired" | "retired" | "superseded";
export const FINAL_STATES: LessonState[] = ["rejected", "expired", "retired", "superseded"];

export interface Lesson {
  schemaVersion: 1;
  id: string;
  statement: string;
  scope: { repo: string; stages: string[]; paths: string[] };
  signatures: string[];
  /** Episode ids the lesson relies on. */
  evidence: string[];
  evidenceRuns: string[];
  /** Who started each evidence run: a lesson cannot be approved by the requester of all its evidence. */
  evidenceRequesters: string[];
  /** Highest risk tier among the evidence runs (two approvers at memory.lessons.twoApproversForTier). */
  tier: RiskTier;
  target: LessonTarget;
  /** Unified diff for CLAUDE.md, a skill, a pack rule or the config. Empty for memory-only. */
  suggestedChange: string;
  state: LessonState;
  approvals: { by: string; at: string }[];
  approvedBy?: string;
  approvedAt?: string;
  expiresAt?: string;
  reviewBy?: string;
  pr?: string;
  supersedes?: string;
  version: number;
  history: { state: LessonState | "approval"; by: string; at: string; comment?: string }[];
  hash: string;
}

export interface Tombstone { id: string; state: "purged"; by: string; at: string; reason: string; previousHash: string }

export interface LoadedLesson {
  lesson: Lesson;
  /** False when the file was changed outside the CLI (its hash does not match the record or the audit log). */
  trusted: boolean;
  problem?: string;
}

const LOCK_STALE_MS = 60_000;
const TIER_RANK: Record<string, number> = { low: 0, medium: 1, high: 2 };

/** Canonical JSON (sorted keys), so the hash does not depend on key order in the file. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

export function lessonHash(l: Omit<Lesson, "hash"> & { hash?: string }): string {
  const { hash: _h, ...rest } = l;
  return sha256(canonical(rest));
}

const lessonPath = (repo: string, id: string) => join(lessonsDir(repo), `${id}.json`);
const lockPath = (repo: string) => join(lessonsDir(repo), ".lock");

/** Hold lessons/.lock while allocating an id or writing a record. A lock older than a minute is taken over. */
export function withLessonLock<T>(repo: string, fn: () => T): T {
  mkdirSync(lessonsDir(repo), { recursive: true });
  const p = lockPath(repo);
  for (let i = 0; ; i++) {
    try {
      closeSync(openSync(p, "wx"));
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (existsSync(p) && Date.now() - statSync(p).mtimeMs > LOCK_STALE_MS) { try { unlinkSync(p); } catch { /* raced */ } continue; }
      if (i > 200) throw new Error(`Lessons are locked by another process (${p}). If none is running, remove the lock file.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return fn(); } finally { try { unlinkSync(p); } catch { /* already gone */ } }
}

function lessonFiles(repo: string): string[] {
  const d = lessonsDir(repo);
  return existsSync(d) ? readdirSync(d).filter((f) => /^L-\d{4,}\.json$/.test(f)).sort() : [];
}

/** The highest id ever allocated plus one; tombstones keep purged ids, so an id is never reused. */
function nextId(repo: string): string {
  const nums = lessonFiles(repo).map((f) => Number(f.slice(2, -5)));
  return `L-${String((nums.length ? Math.max(...nums) : 0) + 1).padStart(4, "0")}`;
}

/** Last hash the memory audit log recorded for each lesson. */
export function auditedLessonHashes(repo: string): Map<string, { version: number; lessonHash: string }> {
  const out = new Map<string, { version: number; lessonHash: string }>();
  const p = memoryAuditPath(repo);
  if (!existsSync(p)) return out;
  for (const line of readFileSync(p, "utf8").split("\n").filter(Boolean)) {
    // The audit record's own "hash" field is its chain hash; the lesson's hash is in lessonHash.
    const r = JSON.parse(line) as { type: string; id?: string; version?: number; lessonHash?: string };
    if ((r.type === "memory.lesson" || r.type === "memory.lesson_purged") && r.id && r.lessonHash) out.set(r.id, { version: r.version ?? 0, lessonHash: r.lessonHash });
  }
  return out;
}

/** Read every lesson file. Tombstones and unknown schema versions are reported, not loaded. */
export function loadLessons(repo: string): { lessons: LoadedLesson[]; problems: string[] } {
  const audited = auditedLessonHashes(repo);
  const lessons: LoadedLesson[] = [];
  const problems: string[] = [];
  for (const f of lessonFiles(repo)) {
    let raw: Record<string, unknown>;
    try { raw = JSON.parse(readFileSync(join(lessonsDir(repo), f), "utf8")); } catch { problems.push(`${f}: not valid JSON`); continue; }
    if (raw.state === "purged") continue;
    if (raw.schemaVersion !== 1) { problems.push(`${f}: unknown schemaVersion ${String(raw.schemaVersion)}; not loaded`); continue; }
    const l = raw as unknown as Lesson;
    const self = lessonHash(l);
    const last = audited.get(l.id);
    let problem: string | undefined;
    if (self !== l.hash) problem = `${l.id}: file content does not match its hash (edited outside the CLI)`;
    else if (!last) problem = `${l.id}: no audit record for this lesson (written outside the CLI)`;
    else if (last.lessonHash !== l.hash) problem = `${l.id}: hash differs from the last audited hash (version ${last.version})`;
    if (problem) problems.push(problem);
    lessons.push({ lesson: l, trusted: !problem, problem });
  }
  return { lessons, problems };
}

export function getLesson(repo: string, id: string): LoadedLesson | undefined {
  return loadLessons(repo).lessons.find((x) => x.lesson.id === id);
}

function rebuildLessonIndex(repo: string): void {
  const idx = Object.fromEntries(loadLessons(repo).lessons.map(({ lesson: l }) => [l.id, { state: l.state, scope: l.scope, signatures: l.signatures, expiresAt: l.expiresAt, version: l.version, hash: l.hash }]));
  const p = join(lessonsDir(repo), "index.json");
  writeFileSync(`${p}.tmp`, JSON.stringify(idx, null, 2));
  renameSync(`${p}.tmp`, p);
}

/** Write a lesson atomically under the lock: bump version, append history, hash, audit (MEM-58, MEM-59, MEM-62). */
function save(repo: string, l: Lesson, change: { state: Lesson["history"][number]["state"]; by: string; comment?: string }): Lesson {
  const at = new Date().toISOString();
  const next: Lesson = { ...l, version: l.version + 1, history: [...l.history, { state: change.state, by: change.by, at, ...(change.comment ? { comment: change.comment } : {}) }], hash: "" };
  next.hash = lessonHash(next);
  const p = lessonPath(repo, l.id);
  writeFileSync(`${p}.tmp`, JSON.stringify(next, null, 2));
  renameSync(`${p}.tmp`, p);
  memoryAudit(repo).write({ type: "memory.lesson", runId: "memory", id: next.id, version: next.version, lessonHash: next.hash, state: next.state, change: change.state, by: change.by, comment: change.comment });
  rebuildLessonIndex(repo);
  return next;
}

export type LessonDraft = Pick<Lesson, "statement" | "scope" | "signatures" | "evidence" | "evidenceRuns" | "evidenceRequesters" | "tier" | "target" | "suggestedChange">;

/** A new lesson in the proposed state (never shown to agents). */
export function proposeLesson(repo: string, d: LessonDraft, by = "reflection"): Lesson {
  return withLessonLock(repo, () => {
    const id = nextId(repo);
    const l: Lesson = { schemaVersion: 1, id, ...d, state: "proposed", approvals: [], version: 0, history: [], hash: "" };
    return save(repo, l, { state: "proposed", by });
  });
}

function addDays(iso: string, days: number): string {
  return new Date(new Date(iso).getTime() + days * 86_400_000).toISOString();
}

export class LessonError extends Error {}

/** Change a lesson's state through the CLI. Every change is versioned, hashed and audited. */
export function decideLesson(repo: string, id: string, action: "approve" | "reject" | "retire" | "renew", by: string, cfg: MemoryConfig["lessons"], comment?: string): Lesson {
  return withLessonLock(repo, () => {
    const found = loadLessons(repo).lessons.find((x) => x.lesson.id === id);
    if (!found) throw new LessonError(`No lesson ${id}. List them with: agenticrig lessons list`);
    const l = found.lesson;
    if (!found.trusted && action !== "retire") throw new LessonError(`${found.problem}. Restore the file, or retire it (agenticrig lessons retire ${id} --by NAME) and let the reflection job propose it again.`);
    const now = new Date().toISOString();
    if (action === "approve") {
      if (l.state !== "proposed") throw new LessonError(`${id} is ${l.state}; only a proposed lesson can be approved.`);
      if (cfg.approvers.length && !cfg.approvers.includes(by)) throw new LessonError(`${by} is not a lesson approver (memory.lessons.approvers: ${cfg.approvers.join(", ")}).`);
      if (l.evidenceRequesters.length && l.evidenceRequesters.every((r) => r === by)) throw new LessonError(`Separation of duties: ${by} started every run this lesson's evidence comes from, so cannot approve it.`);
      if (l.approvals.some((a) => a.by === by)) throw new LessonError(`${by} has already approved ${id}; it needs a different second approver.`);
      const approvals = [...l.approvals, { by, at: now }];
      const needed = TIER_RANK[l.tier] >= TIER_RANK[cfg.twoApproversForTier] ? 2 : 1;
      if (approvals.length < needed) return save(repo, { ...l, approvals }, { state: "approval", by, comment: comment ?? `approval 1 of ${needed}` });
      const expiresAt = addDays(now, cfg.expiryDays);
      return save(repo, { ...l, approvals, state: "active", approvedBy: approvals.map((a) => a.by).join(", "), approvedAt: now, expiresAt, reviewBy: addDays(expiresAt, -14) }, { state: "active", by, comment });
    }
    if (action === "reject") {
      if (l.state !== "proposed") throw new LessonError(`${id} is ${l.state}; only a proposed lesson can be rejected (retire an active one).`);
      return save(repo, { ...l, state: "rejected" }, { state: "rejected", by, comment });
    }
    if (action === "retire") {
      if (FINAL_STATES.includes(l.state)) throw new LessonError(`${id} is already ${l.state}.`);
      return save(repo, { ...l, state: "retired" }, { state: "retired", by, comment });
    }
    if (l.state !== "active") throw new LessonError(`${id} is ${l.state}; only an active lesson can be renewed.`);
    const expiresAt = addDays(now, cfg.expiryDays);
    return save(repo, { ...l, expiresAt, reviewBy: addDays(expiresAt, -14) }, { state: "active", by, comment: comment ?? `renewed until ${expiresAt.slice(0, 10)}` });
  });
}

/** Harness-made transitions: expiry, promotion on merge, supersession, and recording the promotion pull request. */
export function updateLesson(repo: string, id: string, patch: Partial<Pick<Lesson, "state" | "pr">>, by: string, comment: string): Lesson {
  return withLessonLock(repo, () => {
    const found = loadLessons(repo).lessons.find((x) => x.lesson.id === id);
    if (!found) throw new LessonError(`No lesson ${id}.`);
    return save(repo, { ...found.lesson, ...patch }, { state: patch.state ?? found.lesson.state, by, comment });
  });
}

/** Active lessons past their expiry become expired (MEM-38). Returns the ids changed. */
export function expireDue(repo: string, now = new Date().toISOString()): string[] {
  const due = loadLessons(repo).lessons.filter((x) => x.trusted && x.lesson.state === "active" && x.lesson.expiresAt && x.lesson.expiresAt <= now).map((x) => x.lesson.id);
  for (const id of due) updateLesson(repo, id, { state: "expired" }, "harness", "expired: not renewed");
  return due;
}

/** Replace a lesson file with a tombstone (MEM-60); the id is never reused. */
export function purgeLesson(repo: string, id: string, by: string, reason: string): Tombstone {
  return withLessonLock(repo, () => {
    const found = loadLessons(repo).lessons.find((x) => x.lesson.id === id);
    if (!found) throw new LessonError(`No lesson ${id}.`);
    const t: Tombstone = { id, state: "purged", by, at: new Date().toISOString(), reason, previousHash: found.lesson.hash };
    const p = lessonPath(repo, id);
    writeFileSync(`${p}.tmp`, JSON.stringify(t, null, 2));
    renameSync(`${p}.tmp`, p);
    memoryAudit(repo).write({ type: "memory.lesson_purged", runId: "memory", id, by, reason, oldHash: found.lesson.hash, lessonHash: sha256(JSON.stringify(t)) });
    rebuildLessonIndex(repo);
    return t;
  });
}

/** Remove leftover .tmp files from interrupted writes. */
export function cleanTmp(repo: string): string[] {
  const d = lessonsDir(repo);
  if (!existsSync(d)) return [];
  const tmp = readdirSync(d).filter((f) => f.endsWith(".tmp"));
  for (const f of tmp) unlinkSync(join(d, f));
  return tmp;
}

/** Active, trusted lessons that apply to a stage. */
export function activeLessonsFor(repo: string, stage: string, now = new Date().toISOString()): Lesson[] {
  return loadLessons(repo).lessons
    .filter((x) => x.trusted && x.lesson.state === "active" && (!x.lesson.expiresAt || x.lesson.expiresAt > now))
    .map((x) => x.lesson)
    .filter((l) => !l.scope.stages.length || l.scope.stages.includes(stage));
}

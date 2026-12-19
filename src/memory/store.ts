import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuditLog } from "../evidence/audit.js";
import { withFileLock } from "../util/lock.js";

/**
 * Episodic memory: facts about what happened in earlier runs, derived by the harness from its own
 * audit records (never from agent text). Stored per repository in monthly, hash-chained segment files
 * under .agenticrig/memory/episodes/, which no agent can read or write (.agenticrig is protected).
 */

export type EpisodeKind = "check_failed" | "guard_block" | "gate_rejected" | "rework" | "escalation" | "post_step_failed" | "input_finding";
export const EPISODE_KINDS: EpisodeKind[] = ["check_failed", "guard_block", "gate_rejected", "rework", "escalation", "post_step_failed", "input_finding"];

export interface Resolution {
  kind: "next_attempt_passed" | "stage_passed" | "approved_after_rework" | "rerun_passed" | "human_fix" | "step_succeeded";
  /** Files changed between the failure and the fix, when known (paths only). */
  files?: string[];
  runId?: string;
  at: string;
}

export interface Episode {
  id: string;
  repo: string;
  issueKey: string;
  runId: string;
  stage: string;
  attempt?: number;
  kind: EpisodeKind;
  /** Normalised grouping key: stage, kind, check or rule, and a code. */
  signature: string;
  /** Redacted, at most memory.episodes.detailMaxChars characters. */
  detail: string;
  resolution: Resolution | null;
  tier: string;
  packs: string[];
  /** The audit record it came from. */
  source: { audit: string; seq: number; hash: string };
  /** Requester of the run, for separation of duties when a lesson cites it. */
  requestedBy?: string;
  at: string;
  expiresAt: string;
}

type Chain = { seq: number; prevHash: string; hash: string };
type EpisodeRecord = { rec: "episode" } & Episode & Chain;
type ResolutionRecord = { rec: "resolution"; of: string; resolution: Resolution; at: string } & Chain;
type TombstoneRecord = { rec: "tombstone"; id: string; by: string; reason: string; at: string } & Chain;
type SegmentRecord = EpisodeRecord | ResolutionRecord | TombstoneRecord;

export interface SignatureStats {
  signature: string;
  stage: string;
  kind: EpisodeKind;
  count: number;
  runs: string[];
  firstSeen: string;
  lastSeen: string;
  lastResolution: Resolution | null;
  /** Up to 3 example episode ids, newest first. */
  examples: string[];
  /** Files involved (from resolutions), for ranking by overlap with a stage's file plan. */
  files: string[];
  /** Newest redacted detail. */
  detail: string;
}

export interface MemoryIndex {
  version: 1;
  segments: Record<string, string>;
  signatures: Record<string, SignatureStats>;
}

const GENESIS = "0".repeat(64);
const digest = (o: unknown) => createHash("sha256").update(JSON.stringify(o)).digest("hex");
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export const memoryDir = (repo: string) => join(repo, ".agenticrig", "memory");
export const episodesDir = (repo: string) => join(memoryDir(repo), "episodes");
export const lessonsDir = (repo: string) => join(memoryDir(repo), "lessons");

/** `agenticrig memory off` writes this file: nothing is shown to agents until it is removed. Recording continues. */
export const memoryOffFile = (repo: string) => join(memoryDir(repo), "OFF");
export const memoryIsOff = (repo: string) => existsSync(memoryOffFile(repo));

/** Hash-chained log of memory decisions (lesson state changes, purges, reflections) for the repository. */
export const memoryAudit = (repo: string) => new AuditLog(join(memoryDir(repo), "audit.jsonl"));
export const memoryAuditPath = (repo: string) => join(memoryDir(repo), "audit.jsonl");

/** Episode id: a hash of the audit record it came from and its kind, so capturing twice is a no-op. */
export const episodeId = (audit: string, seq: number, kind: string, extra = "") => `ep_${sha256(`${audit}#${seq}#${kind}#${extra}`).slice(0, 16)}`;

function readSegment(path: string): SegmentRecord[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SegmentRecord) : [];
}

function verifyRecords(recs: SegmentRecord[]): number | null {
  let prev = GENESIS;
  for (const r of recs) {
    const { hash, ...rest } = r;
    if (r.prevHash !== prev || digest(rest) !== hash) return r.seq;
    prev = hash;
  }
  return null;
}

function chain<T extends object>(recs: T[]): (T & Chain)[] {
  let prev = GENESIS;
  return recs.map((r, i) => {
    const base = { ...r, seq: i + 1, prevHash: prev };
    const hash = digest(base);
    prev = hash;
    return { ...base, hash } as T & Chain;
  });
}

function writeAtomic(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

/** Merge episodes, resolutions and tombstones into the current view of each episode. */
function mergeRecords(recs: SegmentRecord[], until?: string): Episode[] {
  const eps = new Map<string, Episode>();
  const gone = new Set<string>();
  for (const r of recs) {
    if (until && r.at > until) continue;
    if (r.rec === "episode") { const { rec: _r, seq: _s, prevHash: _p, hash: _h, ...ep } = r; eps.set(ep.id, ep); }
    else if (r.rec === "resolution") { const e = eps.get(r.of); if (e && !e.resolution) e.resolution = r.resolution; }
    else gone.add(r.id);
  }
  return [...eps.values()].filter((e) => !gone.has(e.id));
}

/** Aggregate episodes per signature: counts, runs, last seen, last resolution. */
export function aggregate(episodes: Episode[]): Record<string, SignatureStats> {
  const out: Record<string, SignatureStats> = {};
  for (const e of [...episodes].sort((a, b) => a.at.localeCompare(b.at))) {
    const s = (out[e.signature] ??= { signature: e.signature, stage: e.stage, kind: e.kind, count: 0, runs: [], firstSeen: e.at, lastSeen: e.at, lastResolution: null, examples: [], files: [], detail: e.detail });
    s.count++;
    if (!s.runs.includes(e.runId)) s.runs.push(e.runId);
    s.lastSeen = e.at;
    s.detail = e.detail;
    if (e.resolution) s.lastResolution = e.resolution;
    s.examples = [e.id, ...s.examples].slice(0, 3);
    for (const f of e.resolution?.files ?? []) if (!s.files.includes(f)) s.files.push(f);
    s.files = s.files.slice(0, 20);
  }
  return out;
}

export class MemoryStore {
  constructor(readonly repo: string) {}

  private segmentPath(at: string): string {
    return join(episodesDir(this.repo), `${at.slice(0, 7)}.jsonl`);
  }

  segments(): string[] {
    const d = episodesDir(this.repo);
    return existsSync(d) ? readdirSync(d).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort() : [];
  }

  private records(): SegmentRecord[] {
    return this.segments().flatMap((f) => readSegment(join(episodesDir(this.repo), f)));
  }

  private lockPath(): string {
    return join(memoryDir(this.repo), ".store.lock");
  }

  private append(rec: Omit<EpisodeRecord, keyof Chain> | Omit<ResolutionRecord, keyof Chain> | Omit<TombstoneRecord, keyof Chain>): void {
    withFileLock(this.lockPath(), () => {
      mkdirSync(episodesDir(this.repo), { recursive: true });
      const path = this.segmentPath(rec.at);
      const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
      const last = lines.length ? (JSON.parse(lines[lines.length - 1]) as Chain) : undefined;
      const base = { ...rec, seq: (last?.seq ?? 0) + 1, prevHash: last?.hash ?? GENESIS };
      appendFileSync(path, JSON.stringify({ ...base, hash: digest(base) }) + "\n");
    });
  }

  /** Every live episode (resolutions applied, purged and expired ones left out), optionally as of a time. */
  episodes(opts: { until?: string; now?: string } = {}): Episode[] {
    const now = opts.now ?? opts.until ?? new Date().toISOString();
    return mergeRecords(this.records(), opts.until).filter((e) => e.expiresAt > now);
  }

  has(id: string): boolean {
    return this.records().some((r) => (r.rec === "episode" && r.id === id));
  }

  /** Ids of stored episodes and of purged ones (tombstones), for checking memory.write records in run audit logs. */
  knownIds(): { live: Set<string>; purged: Set<string> } {
    const live = new Set<string>(), purged = new Set<string>();
    for (const r of this.records()) { if (r.rec === "episode") live.add(r.id); else if (r.rec === "tombstone") purged.add(r.id); }
    return { live, purged };
  }

  /** Every episode including expired ones, for rescans and metrics. */
  allEpisodes(): Episode[] {
    return mergeRecords(this.records());
  }

  /** Append new episodes; ones already stored (same id) are skipped. Returns the ids written. */
  add(eps: Episode[]): string[] {
    const known = new Set(this.records().filter((r) => r.rec === "episode").map((r) => (r as EpisodeRecord).id));
    const written: string[] = [];
    for (const e of eps) {
      if (known.has(e.id)) continue;
      this.append({ rec: "episode", ...e });
      known.add(e.id);
      written.push(e.id);
    }
    if (written.length) this.saveIndex();
    return written;
  }

  /** Record how an episode was resolved (a later attempt, run or decision fixed it). */
  resolve(of: string, resolution: Resolution): void {
    this.append({ rec: "resolution", of, resolution, at: resolution.at });
    this.saveIndex();
  }

  /**
   * Retention: whole monthly segments are deleted once every episode in them has expired, so a
   * segment's chain is never rewritten for retention. Returns the segments removed.
   */
  applyRetention(now = new Date().toISOString()): string[] {
    const removed: string[] = [];
    for (const f of this.segments()) {
      const recs = readSegment(join(episodesDir(this.repo), f)).filter((r): r is EpisodeRecord => r.rec === "episode");
      if (recs.length && recs.every((r) => r.expiresAt <= now)) {
        unlinkSync(join(episodesDir(this.repo), f));
        removed.push(f);
      }
    }
    if (removed.length) {
      this.saveIndex();
      memoryAudit(this.repo).write({ type: "memory.retention", runId: "memory", removed });
    }
    return removed;
  }

  /**
   * Right to forget: rewrite each affected segment with a tombstone in place of every removed record,
   * re-chain it, and return the old and new segment hashes so the removal itself is evidenced.
   * When both signature and runId are given, both must match (AND).
   */
  purge(match: { signature?: string; runId?: string }, by: string, reason: string): { removed: number; segments: { file: string; oldHash: string; newHash: string }[] } {
    if (!match.signature && !match.runId) return { removed: 0, segments: [] };
    return withFileLock(this.lockPath(), () => {
      const at = new Date().toISOString();
      const changed: { file: string; oldHash: string; newHash: string }[] = [];
      let removed = 0;
      // Ids across every segment first: a resolution can sit in a later month than its episode.
      const hit = (r: SegmentRecord) =>
        r.rec === "episode"
        && (!match.signature || r.signature === match.signature)
        && (!match.runId || r.runId === match.runId);
      const ids = new Set(this.records().filter(hit).map((r) => (r as EpisodeRecord).id));
      if (!ids.size) return { removed: 0, segments: [] };
      for (const f of this.segments()) {
        const path = join(episodesDir(this.repo), f);
        const recs = readSegment(path);
        if (!recs.some((r) => (r.rec === "episode" && ids.has(r.id)) || (r.rec === "resolution" && ids.has(r.of)))) continue;
        const next = recs.map(({ seq: _s, prevHash: _p, hash: _h, ...r }) => {
          if (r.rec === "episode" && ids.has(r.id)) { removed++; return { rec: "tombstone" as const, id: r.id, by, reason, at }; }
          if (r.rec === "resolution" && ids.has(r.of)) return { rec: "tombstone" as const, id: `${r.of}:resolution`, by, reason, at };
          return r;
        });
        const rechained = chain(next as object[]) as unknown as SegmentRecord[];
        const oldHash = recs[recs.length - 1]?.hash ?? GENESIS;
        writeAtomic(path, rechained.map((r) => JSON.stringify(r)).join("\n") + "\n");
        changed.push({ file: f, oldHash, newHash: rechained[rechained.length - 1].hash });
      }
      if (removed) this.saveIndex();
      return { removed, segments: changed };
    });
  }

  /** Check every segment's chain. */
  verify(): { ok: boolean; problems: string[]; records: number } {
    const problems: string[] = [];
    let records = 0;
    for (const f of this.segments()) {
      const recs = readSegment(join(episodesDir(this.repo), f));
      records += recs.length;
      const broken = verifyRecords(recs);
      if (broken !== null) problems.push(`episodes/${f}: chain broken at record ${broken}`);
    }
    return { ok: problems.length === 0, problems, records };
  }

  private segmentHashes(): Record<string, string> {
    return Object.fromEntries(this.segments().map((f) => { const r = readSegment(join(episodesDir(this.repo), f)); return [f, r[r.length - 1]?.hash ?? GENESIS]; }));
  }

  saveIndex(): MemoryIndex {
    const idx: MemoryIndex = { version: 1, segments: this.segmentHashes(), signatures: aggregate(this.episodes()) };
    mkdirSync(memoryDir(this.repo), { recursive: true });
    writeAtomic(join(memoryDir(this.repo), "index.json"), JSON.stringify(idx, null, 2));
    return idx;
  }

  /** The derived index; rebuilt from the segments when missing, unreadable or out of step with them. */
  index(): MemoryIndex {
    const p = join(memoryDir(this.repo), "index.json");
    try {
      const idx = JSON.parse(readFileSync(p, "utf8")) as MemoryIndex;
      if (idx.version === 1 && JSON.stringify(idx.segments) === JSON.stringify(this.segmentHashes())) return idx;
    } catch { /* missing or unreadable: rebuild */ }
    return this.saveIndex();
  }

  /** Hash of the current index (segments and signatures), recorded in run snapshots. */
  indexHash(): string {
    return digest(this.index());
  }
}

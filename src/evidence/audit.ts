import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { withFileLock } from "../util/lock.js";

export interface AuditEvent {
  type: string;
  runId: string;
  stage?: string;
  [key: string]: unknown;
}

interface AuditRecord extends AuditEvent {
  seq: number;
  at: string;
  prevHash: string;
  hash: string;
}

const GENESIS = "0".repeat(64);

function digest(r: Omit<AuditRecord, "hash">): string {
  return createHash("sha256").update(JSON.stringify(r)).digest("hex");
}

/**
 * Append-only, hash-chained JSONL log. Every record carries the hash of the
 * previous one, so any edit or deletion breaks the chain and `verify()` fails.
 */
export class AuditLog {
  private seq = 0;
  private prevHash = GENESIS;
  /** File size after this instance last read or wrote it; a different size means another writer appended. */
  private size = -1;

  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.sync();
  }

  private sync(): void {
    if (!existsSync(this.path)) { this.seq = 0; this.prevHash = GENESIS; this.size = 0; return; }
    const text = readFileSync(this.path, "utf8");
    const lines = text.split("\n").filter(Boolean);
    if (lines.length) {
      const last = JSON.parse(lines[lines.length - 1]) as AuditRecord;
      this.seq = last.seq;
      this.prevHash = last.hash;
    }
    this.size = Buffer.byteLength(text);
  }

  write(event: AuditEvent): void {
    // Several writers may share one log (a run and an approval, reflection and lesson decisions): lock and chain to the real last record.
    withFileLock(`${this.path}.lock`, () => {
      if ((existsSync(this.path) ? statSync(this.path).size : 0) !== this.size) this.sync();
      const base = { ...event, seq: this.seq + 1, at: new Date().toISOString(), prevHash: this.prevHash };
      const record: AuditRecord = { ...base, hash: digest(base) };
      const line = JSON.stringify(record) + "\n";
      appendFileSync(this.path, line);
      this.seq = record.seq;
      this.prevHash = record.hash;
      this.size += Buffer.byteLength(line);
    });
  }

  /** Returns the first broken sequence number, or null when the chain is intact. */
  static verify(path: string): { ok: boolean; brokenAt: number | null; records: number } {
    if (!existsSync(path)) return { ok: true, brokenAt: null, records: 0 };
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    let prev = GENESIS;
    for (const line of lines) {
      const rec = JSON.parse(line) as AuditRecord;
      const { hash, ...rest } = rec;
      if (rec.prevHash !== prev || digest(rest) !== hash) return { ok: false, brokenAt: rec.seq, records: lines.length };
      prev = hash;
    }
    return { ok: true, brokenAt: null, records: lines.length };
  }
}

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";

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

  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
      if (lines.length) {
        const last = JSON.parse(lines[lines.length - 1]) as AuditRecord;
        this.seq = last.seq;
        this.prevHash = last.hash;
      }
    }
  }

  write(event: AuditEvent): void {
    const base = { ...event, seq: this.seq + 1, at: new Date().toISOString(), prevHash: this.prevHash };
    const record: AuditRecord = { ...base, hash: digest(base) };
    appendFileSync(this.path, JSON.stringify(record) + "\n");
    this.seq = record.seq;
    this.prevHash = record.hash;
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

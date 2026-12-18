import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/evidence/audit.js";

test("hash chain verifies, survives reopen, and detects tampering", () => {
  const p = join(mkdtempSync(join(tmpdir(), "audit-")), "audit.jsonl");
  const a = new AuditLog(p);
  a.write({ type: "run.start", runId: "R1" });
  a.write({ type: "gate", runId: "R1", gate: "spec", status: "approved", by: "alex" });
  new AuditLog(p).write({ type: "run.done", runId: "R1" });
  assert.deepEqual(AuditLog.verify(p), { ok: true, brokenAt: null, records: 3 });
  writeFileSync(p, readFileSync(p, "utf8").replace('"by":"alex"', '"by":"mallory"'));
  const r = AuditLog.verify(p);
  assert.equal(r.ok, false);
  assert.equal(r.brokenAt, 2);
});

test("two writers on one log keep a single intact chain", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const p = join(mkdtempSync(join(tmpdir(), "audit-")), "a.jsonl");
  const a = new AuditLog(p), b = new AuditLog(p);
  a.write({ type: "x", runId: "r" });
  b.write({ type: "y", runId: "r" });
  a.write({ type: "z", runId: "r" });
  assert.deepEqual(AuditLog.verify(p), { ok: true, brokenAt: null, records: 3 });
});

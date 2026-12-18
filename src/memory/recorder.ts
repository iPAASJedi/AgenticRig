import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { MemoryConfig } from "../config/schema.js";
import type { PatternSensor } from "../config/load.js";
import { redact } from "../guards/untrusted.js";
import { parseGitHubRemote } from "../integrations/github/client.js";
import { git } from "../util/exec.js";
import { episodeId, memoryDir, MemoryStore, sha256, type Episode, type EpisodeKind, type Resolution } from "./store.js";

/**
 * Derives episodes from a run's hash-chained audit log after each step. Deterministic and model-free:
 * only the harness's own records are read, and free text (comments, reasons, check output) is either
 * left out, kept as a hash, or redacted and cut short. Never blocks a run.
 */

interface AuditRec { seq: number; hash: string; at: string; type: string; runId: string; stage?: string; [k: string]: unknown }

interface OpenEpisode { id: string; kind: EpisodeKind; stage: string; attempt?: number; gate?: string; touchedFrom: number }
interface Cursor { seq: number; open: OpenEpisode[]; touched: Record<string, string[]>; attempt: Record<string, number> }

export interface RunContext {
  issueKey: string;
  runId: string;
  tier: string;
  packs: string[];
  requestedBy?: string;
  /** gate id -> stage that the gate follows. */
  gateStage: Record<string, string>;
}

const cursorPath = (repo: string) => join(memoryDir(repo), "cursor.json");

function loadCursors(repo: string): Record<string, Cursor> {
  try { return JSON.parse(readFileSync(cursorPath(repo), "utf8")) as Record<string, Cursor>; } catch { return {}; }
}

/** owner/name from the origin remote, or the folder name: the scope key every episode carries. */
export function repoName(repo: string): string {
  try {
    const url = git(["remote", "get-url", "origin"], repo);
    const p = parseGitHubRemote(url);
    if (p) return `${p.owner}/${p.repo}`;
  } catch { /* no remote */ }
  return basename(repo);
}

/** A short code that groups failures of one kind: a TypeScript error, a rule id, an HTTP status. */
export function errorCode(text: string): string {
  const m = text.match(/\b(TS\d{3,5}|ERR_[A-Z_]+|HTTP \d{3}|[A-Z]{2,6}-?\d{3,5}|E[A-Z]{3,})\b/);
  return m ? m[1] : "";
}

/** Redact with the run's sensors, strip numbers long enough to identify a record, cut to length. */
export function cleanDetail(text: string, sensors: PatternSensor[], max: number): string {
  const one = text.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 2).join(" ");
  const { text: red } = redact(one, sensors);
  const stripped = red.replace(/\b\d{6,}\b/g, "#").replace(/\b[A-Z]{2,4}-\d{6,}\b/g, "#");
  return stripped.length > max ? `${stripped.slice(0, max - 1)}…` : stripped;
}

/** The part of a guard denial that identifies it: the command word that was refused, or the top-level path. */
function guardKey(reason: string, input: Record<string, unknown>): string {
  const seg = reason.match(/^"([^"]+)"/)?.[1];
  if (seg) return seg.trim().split(/\s+/)[0];
  const cmd = typeof input.command === "string" ? input.command : "";
  if (cmd) return cmd.trim().split(/\s+/)[0];
  const p = String(input.file_path ?? input.path ?? input.notebook_path ?? "");
  if (p) { const parts = p.replace(/^\.?\//, "").split("/"); return parts.length > 1 ? `${parts[0]}/**` : parts[0]; }
  if (/Skill/.test(reason)) return "skill";
  return "other";
}

/** Same categories as the delivery report, kept here so memory does not depend on reporting. */
export function denialCategory(reason: string): string {
  if (/Skill .*not enabled|full skill name/i.test(reason)) return "skill allow-list";
  if (/tests are owned by the test stage/i.test(reason)) return "test ownership";
  if (/agent guidance and pipeline configuration/i.test(reason)) return "read-only guidance";
  if (/protected path|outside the repository|leaves the repository/i.test(reason)) return "protected or outside paths";
  if (/write scope|is read-only/i.test(reason)) return "write scope";
  if (/Write blocked before it happened/i.test(reason)) return "sensitive content in a write";
  if (/valid FHIR/i.test(reason)) return "FHIR validation on write";
  if (/not on the .* stage's tool list/i.test(reason)) return "tool list";
  if (/allow-list|shell commands|Command substitution|blocked by harness policy/i.test(reason)) return "command allow-list";
  return "other";
}

const STEP: Record<string, string> = { build: "commit", review: "pull-request", release: "push" };

export interface CaptureResult { written: string[]; resolved: string[] }

/**
 * Read the audit records written since the last capture for this issue, derive episodes, link
 * resolutions, and append them to the store. Each new episode is also recorded in the run's own
 * audit log as memory.write, through the `onWrite` callback.
 */
export function captureEpisodes(repo: string, auditPath: string, ctx: RunContext, cfg: MemoryConfig, sensors: PatternSensor[], onWrite?: (id: string) => void): CaptureResult {
  if (!existsSync(auditPath)) return { written: [], resolved: [] };
  const cursors = loadCursors(repo);
  const c: Cursor = cursors[ctx.issueKey] ?? { seq: 0, open: [], touched: {}, attempt: {} };
  const recs = readFileSync(auditPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as AuditRec).filter((r) => r.seq > c.seq);
  if (!recs.length) return { written: [], resolved: [] };
  const store = new MemoryStore(repo);
  const name = repoName(repo);
  const max = cfg.episodes.detailMaxChars;
  const eps: Episode[] = [];
  const resolutions: { of: string; res: Resolution }[] = [];
  const expires = (at: string) => new Date(new Date(at).getTime() + cfg.episodes.retentionDays * 86_400_000).toISOString();

  const episode = (r: AuditRec, kind: EpisodeKind, stage: string, signature: string, detail: string, extra = "", attempt?: number, gate?: string): void => {
    const id = episodeId(ctx.issueKey, r.seq, kind, extra);
    if (eps.some((e) => e.id === id)) return;
    eps.push({
      id, repo: name, issueKey: ctx.issueKey, runId: r.runId || ctx.runId, stage, attempt, kind, signature, detail: cleanDetail(detail, sensors, max),
      resolution: null, tier: ctx.tier, packs: ctx.packs, source: { audit: ctx.issueKey, seq: r.seq, hash: r.hash }, requestedBy: ctx.requestedBy,
      at: r.at, expiresAt: expires(r.at),
    });
    if (kind !== "input_finding") c.open.push({ id, kind, stage, attempt, gate, touchedFrom: (c.touched[stage] ?? []).length });
  };
  const resolve = (pred: (o: OpenEpisode) => boolean, kind: (o: OpenEpisode) => Resolution["kind"], r: AuditRec, stage?: string): void => {
    const keep: OpenEpisode[] = [];
    for (const o of c.open) {
      if (!pred(o)) { keep.push(o); continue; }
      const files = stage ? [...new Set((c.touched[stage] ?? []).slice(o.touchedFrom))].slice(0, 10) : [];
      resolutions.push({ of: o.id, res: { kind: kind(o), runId: r.runId, at: r.at, ...(files.length ? { files } : {}) } });
    }
    c.open = keep;
  };

  for (const r of recs) {
    const stage = r.stage ?? "";
    switch (r.type) {
      case "stage.attempt":
        c.attempt[stage] = Number(r.attempt ?? 1);
        break;
      case "tool.post": {
        const p = (r.input as Record<string, unknown> | undefined)?.file_path;
        if (typeof p === "string" && /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(String(r.tool))) (c.touched[stage] ??= []).push(p.replace(/^\.?\//, ""));
        break;
      }
      case "tool.pre":
      case "tool.denied": {
        if (r.type === "tool.pre" && r.allowed !== false) {
          // Dry runs write through the guard without a PostToolUse hook: count allowed writes as touched files.
          const p = (r.input as Record<string, unknown> | undefined)?.file_path;
          if (r.dryRun && typeof p === "string" && r.tool === "Write") (c.touched[stage] ??= []).push(p.replace(/^\.?\//, ""));
          break;
        }
        const reason = String(r.reason ?? "");
        const cat = denialCategory(reason);
        const key = guardKey(reason, (r.input as Record<string, unknown>) ?? {});
        episode(r, "guard_block", stage, `${stage}:guard_block:${cat}:${key}`, `${r.tool}: ${reason}`, "", c.attempt[stage]);
        break;
      }
      case "stage.sensors": {
        const attempt = Number(r.attempt ?? c.attempt[stage] ?? 1);
        if (r.ok === true) {
          resolve((o) => o.stage === stage && ["check_failed", "guard_block", "escalation", "rework"].includes(o.kind),
            (o) => (o.kind === "escalation" ? "human_fix" : o.kind === "rework" ? "rerun_passed" : o.kind === "check_failed" && o.attempt !== undefined && o.attempt < attempt ? "next_attempt_passed" : "stage_passed"), r, stage);
          c.touched[stage] = [];
          break;
        }
        type Failure = { name: string; code?: string; line?: string };
        const failures: Failure[] = (r.failures as Failure[] | undefined)
          ?? ((r.results as { name: string; ok: boolean }[] | undefined) ?? []).filter((x) => !x.ok).map((x) => ({ name: x.name }));
        failures.forEach((f, i) => episode(r, "check_failed", stage, `${stage}:check_failed:${f.name}${f.code ? `:${f.code}` : ""}`, f.line ? `${f.name}: ${f.line}` : `${f.name} failed`, String(i), attempt));
        if (!failures.length && r.agentError) episode(r, "check_failed", stage, `${stage}:check_failed:agent:${String(r.agentError).split(/\s+/)[0].slice(0, 40)}`, `agent session ended: ${String(r.agentError)}`, "agent", attempt);
        break;
      }
      case "gate": {
        const gate = String(r.gate ?? "");
        const gStage = ctx.gateStage[gate] ?? gate;
        if (r.status === "rejected") {
          const h = sha256(String(r.comment ?? "")).slice(0, 8);
          episode(r, "gate_rejected", gStage, `${gStage}:gate_rejected:${gate}:${h}`, `The ${gate} gate was rejected by a reviewer. The comment is kept only as hash ${h}; read it in Jira.`, "", undefined, gate);
        } else if (r.status === "approved") {
          resolve((o) => o.kind === "gate_rejected" && o.gate === gate, () => "approved_after_rework", r);
        }
        break;
      }
      case "run.rework": {
        const from = String(r.from ?? "");
        episode(r, "rework", from, `${from}:rework:${from}`, `Rework requested from the ${from} stage after its gates were approved. Reason kept only as hash ${sha256(String(r.reason ?? "")).slice(0, 8)}.`);
        break;
      }
      case "run.escalated": {
        const check = String(r.reason ?? "").match(/attempt\(s\): ([\w.-]+):/)?.[1] ?? "agent";
        episode(r, "escalation", stage, `${stage}:escalation:${check}`, String(r.reason ?? "escalated"));
        break;
      }
      case "stage.after-failed": {
        const err = String(r.error ?? "");
        const cls = err.match(/\b([1-5]\d{2})\b/) ? `HTTP ${err.match(/\b([1-5]\d{2})\b/)![1]}` : err.split(/[\s:]+/).slice(0, 2).join(" ").toLowerCase() || "error";
        episode(r, "post_step_failed", stage, `${stage}:post_step_failed:${STEP[stage] ?? "publish"}:${cls}`, err);
        break;
      }
      case "stage.after-done":
        resolve((o) => o.kind === "post_step_failed" && o.stage === stage, () => "step_succeeded", r);
        break;
      case "input.blocked":
        for (const sensor of new Set(((r.hits as { sensor: string }[] | undefined) ?? []).map((h) => h.sensor))) {
          episode(r, "input_finding", "intake", `intake:input_finding:${sensor}`, `Work item text matched the ${sensor} input sensor; the run did not start.`, sensor);
        }
        break;
      case "input.injection-signals":
        for (const n of new Set(((r.signals as { names: string[] }[] | undefined) ?? []).flatMap((x) => x.names))) {
          episode(r, "input_finding", "intake", `intake:input_finding:${n}`, `Instruction-like text (${n}) in Jira content; the run was raised to high risk.`, n);
        }
        break;
      default:
        break;
    }
    c.seq = r.seq;
  }

  // Resolutions found in the same capture are folded into the episode before it is written.
  const pending = new Map(eps.map((e) => [e.id, e]));
  const later: { of: string; res: Resolution }[] = [];
  for (const x of resolutions) {
    const e = pending.get(x.of);
    if (e) e.resolution = x.res; else later.push(x);
  }
  const written = store.add(eps);
  for (const x of later) store.resolve(x.of, x.res);
  for (const id of written) onWrite?.(id);
  cursors[ctx.issueKey] = c;
  mkdirSync(memoryDir(repo), { recursive: true });
  writeFileSync(cursorPath(repo), JSON.stringify(cursors, null, 2));
  return { written, resolved: resolutions.map((x) => x.of) };
}

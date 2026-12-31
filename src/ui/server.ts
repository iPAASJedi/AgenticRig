import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { AddressInfo } from "node:net";
import type { LoadedConfig } from "../config/load.js";
import type { RiskTier } from "../config/schema.js";
import type { JiraClient, WorkItem } from "../integrations/jira/client.js";
import { ensureHarnessDir, harnessDir, killInfo, runDir } from "../orchestrator/state.js";
import { gatesFor, ruleTier } from "../orchestrator/risk.js";
import { PLAN_GATES, planDir } from "../planning/state.js";
import { MAX_ANSWERS, MAX_ANSWER_CHARS, isQuestionId } from "../gates/answers.js";
import { deliveryRecording, isIssueKey, listRecordings, planRecording, recordingSummary, type Lane, type Recording } from "./recordings.js";

/**
 * `agenticrig ui`: the web console. One page (src/ui/index.html) that replays recorded runs and,
 * when served from here, starts plan and delivery runs for real and takes gate decisions.
 *
 * The console only drives the CLI (plan, run, approve, kill) as child processes, so every rule the
 * CLI enforces still holds: --yes only with --dry-run (the console never passes it), separation of
 * duties on approvals, the kill switch. It listens on loopback only, checks the Host header, and
 * needs a per-start token on every POST.
 */

export interface IssueRow {
  key: string; summary: string; status: string; issueType: string; labels: string[]; parent?: string;
  lane: Lane; tier: RiskTier; tierReasons: string[]; gates: string[]; recordings: string[];
}

export interface ConsoleOptions {
  repo: string;
  harnessRoot: string;
  lc: LoadedConfig;
  port?: number;
  jira?: JiraClient;
  /** How to run the CLI: [executable, ...args]. Defaults to this harness's src/cli.ts through tsx. */
  cli?: string[];
  /** How long a killed job may take to stop by itself before the console ends it (default 20 s). */
  killGraceMs?: number;
  log?: (m: string) => void;
}

interface Job { key: string; lane: Lane; child: ChildProcess; lines: string[]; startedAt: string; exitCode: number | null | undefined; dryRun: boolean }

const PAGE = () => readFileSync(new URL("./index.html", import.meta.url), "utf8");
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const MAX_BODY = 16_384;

export function laneFor(issueType: string): Lane {
  return /^epic$/i.test(issueType) ? "plan" : "delivery";
}

function localIssues(repo: string): WorkItem[] {
  const dir = join(harnessDir(repo), "issues");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).flatMap((f) => {
    try { return [JSON.parse(readFileSync(join(dir, f), "utf8")) as WorkItem & { parent?: string }]; } catch { return []; }
  });
}

/** The picker's rows: Jira when connected, else .agenticrig/issues/*.json; plus what each item's tier and gates would be. */
export async function issueRows(o: Pick<ConsoleOptions, "repo" | "lc" | "jira">, recordings: Recording[]): Promise<IssueRow[]> {
  const cfg = o.lc.config;
  const project = cfg.jira.projectKey;
  let raw: (Omit<WorkItem, "description" | "url"> & { parent?: string })[] = localIssues(o.repo);
  if (o.jira && project) {
    try { raw = await o.jira.listIssues(`project = ${project} ORDER BY key ASC`, 200); } catch { /* offline: fall back to .agenticrig/issues */ }
  }
  const rows: IssueRow[] = raw.filter((i) => isIssueKey(i.key)).map((i) => {
    const lane = laneFor(i.issueType);
    const { tier, reasons } = ruleTier({ ...i, description: "", url: "" } as WorkItem, cfg.risk);
    const gates = lane === "plan" ? [...(cfg.planning.gates[tier] ?? []), "backlog"] : gatesFor(tier, cfg.gates);
    return { key: i.key, summary: i.summary, status: i.status, issueType: i.issueType, labels: i.labels ?? [], parent: i.parent, lane, tier, tierReasons: reasons, gates, recordings: recordings.filter((r) => r.key === i.key).map((r) => r.id) };
  });
  for (const r of recordings) if (!rows.some((x) => x.key === r.key)) {
    rows.push({ key: r.key, summary: r.title ?? r.key, status: "", issueType: r.lane === "plan" ? "Epic" : "Story", labels: [], lane: r.lane, tier: r.tier as RiskTier, tierReasons: r.tierReasons, gates: Object.keys(r.gates), recordings: [r.id] });
  }
  const n = (k: string) => Number(k.split("-")[1]);
  return rows.sort((a, b) => n(a.key) - n(b.key));
}

const json = (s: string) => s.replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

/** A standalone replay page: the console with the project's issues and recordings embedded. */
export function exportPage(data: { project?: string; issues: IssueRow[]; recordings: Recording[] }): string {
  const payload = json(JSON.stringify({ ...data, exportedAt: new Date().toISOString() }));
  return PAGE().replace("<!--AGENTICRIG:DATA-->", `<script id="agenticrig-data" type="application/json">${payload}</script>`);
}

/** The pending gate request for a plan or run, if any (summary and evidence only). */
function pendingGate(repo: string, key: string, lane: Lane): { gate: string; summary?: string; evidence?: string[]; tier?: string; dryRun?: boolean; questions?: { id: string; text: string; source: string }[] } | undefined {
  const dir = join(lane === "plan" ? planDir(repo, key) : runDir(repo, key), "gates");
  if (!existsSync(dir)) return undefined;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    try {
      const d = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (d.status === "pending" && d.request) return { gate: basename(f, ".json"), summary: String(d.request.summary ?? "").slice(0, 3000), evidence: (d.request.evidence ?? []).slice(0, 20), tier: d.request.tier, dryRun: d.request.dryRun === true, questions: (d.request.questions ?? []).slice(0, MAX_ANSWERS).map((q: { id: string; text: string; source: string }) => ({ id: String(q.id), text: String(q.text).slice(0, 1000), source: String(q.source) })) };
    } catch { /* ignore */ }
  }
  return undefined;
}

export async function startConsole(o: ConsoleOptions): Promise<{ url: string; port: number; token: string; server: Server; close: () => Promise<void> }> {
  const token = randomBytes(24).toString("base64url");
  const jobs = new Map<string, Job>();
  const cli = o.cli ?? [process.execPath, "--import", "tsx", join(o.harnessRoot, "src", "cli.ts")];
  const log = o.log ?? (() => {});
  const project = o.lc.config.jira.projectKey;
  let issueCache: { at: number; rows: IssueRow[] } | undefined;

  const runCli = (args: string[], onLine?: (l: string) => void): ChildProcess => {
    const child = spawn(cli[0], [...cli.slice(1), ...args, "--repo", o.repo], { cwd: o.harnessRoot, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    const take = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? "";
      for (const p of parts) onLine?.(p.replace(ANSI, ""));
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    child.on("close", () => { if (buf) onLine?.(buf.replace(ANSI, "")); });
    return child;
  };
  const runCliOnce = (args: string[]) => new Promise<{ code: number | null; output: string }>((res) => {
    const lines: string[] = [];
    runCli(args, (l) => lines.push(l)).on("close", (code) => res({ code, output: lines.join("\n") }));
  });

  const send = (res: ServerResponse, code: number, body: unknown, type = "application/json; charset=utf-8") => {
    res.writeHead(code, {
      "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const readBody = (req: IncomingMessage) => new Promise<Record<string, unknown>>((res, rej) => {
    let n = 0; const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => { n += c.length; if (n > MAX_BODY) { rej(new Error("body too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { res(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch { rej(new Error("invalid JSON")); } });
    req.on("error", rej);
  });
  const tokenOk = (req: IncomingMessage) => {
    const got = Buffer.from(String(req.headers["x-agenticrig-token"] ?? ""));
    const want = Buffer.from(token);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const recordingFor = (key: string, lane: Lane) => (lane === "plan" ? planRecording(o.repo, key) : deliveryRecording(o.repo, key));

  let port = 0;
  const server = createServer(async (req, res) => {
    try {
      const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
      if (!hosts.has(String(req.headers.host))) return send(res, 421, { error: "This console only answers on localhost." });
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      const path = url.pathname;
      if (req.method === "POST") {
        const origin = req.headers.origin;
        if (!tokenOk(req) || (origin && origin !== `http://${req.headers.host}`)) return send(res, 403, { error: "Missing or wrong console token." });
      } else if (req.method !== "GET") return send(res, 405, { error: "Method not allowed." });

      if (req.method === "GET" && (path === "/" || path === "/index.html")) {
        const boot = json(JSON.stringify({ token, project, repo: basename(o.repo) }));
        return send(res, 200, PAGE().replace("<!--AGENTICRIG:DATA-->", `<script id="agenticrig-console" type="application/json">${boot}</script>`), "text/html; charset=utf-8");
      }
      if (req.method === "GET" && path === "/favicon.ico") { res.writeHead(204); return res.end(); }
      if (req.method === "GET" && path === "/api/info") {
        const env = process.env;
        return send(res, 200, {
          live: true, project, repo: basename(o.repo), jira: !!o.jira,
          model: !!(env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN || env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX || env.CLAUDE_CODE_USE_FOUNDRY),
          provider: env.CLAUDE_CODE_USE_BEDROCK ? "Amazon Bedrock" : env.CLAUDE_CODE_USE_VERTEX ? "Google Vertex AI" : env.CLAUDE_CODE_USE_FOUNDRY ? "Microsoft Foundry" : "Anthropic API",
          stages: o.lc.config.stages.map((s) => s.id), planGates: PLAN_GATES, jobs: [...jobs.values()].filter((j) => j.exitCode === undefined).map((j) => ({ key: j.key, lane: j.lane })),
        });
      }
      if (req.method === "GET" && path === "/api/issues") {
        if (!issueCache || Date.now() - issueCache.at > 30_000 || url.searchParams.has("refresh")) {
          issueCache = { at: Date.now(), rows: await issueRows(o, listRecordings(o.repo)) };
        }
        return send(res, 200, { project, issues: issueCache.rows });
      }
      if (req.method === "GET" && path === "/api/recordings") return send(res, 200, listRecordings(o.repo).map(recordingSummary));
      const recMatch = path.match(/^\/api\/recording\/([A-Z][A-Z0-9_]+-\d+):(plan|delivery)$/);
      if (req.method === "GET" && recMatch) {
        const r = listRecordings(o.repo).find((x) => x.id === `${recMatch[1]}:${recMatch[2]}`);
        return r ? send(res, 200, r) : send(res, 404, { error: "No recording." });
      }
      const liveMatch = path.match(/^\/api\/live\/([A-Z][A-Z0-9_]+-\d+)$/);
      if (req.method === "GET" && liveMatch) {
        const key = liveMatch[1];
        const lane = url.searchParams.get("lane") === "plan" ? "plan" : "delivery";
        const since = Number(url.searchParams.get("since") ?? 0) || 0;
        const logFrom = Number(url.searchParams.get("logFrom") ?? 0) || 0;
        const job = jobs.get(key);
        const r = recordingFor(key, lane);
        return send(res, 200, {
          job: job ? { lane: job.lane, running: job.exitCode === undefined, exitCode: job.exitCode ?? null, dryRun: job.dryRun, startedAt: job.startedAt, lines: job.lines.slice(logFrom), lineCount: job.lines.length } : null,
          recording: r ? { ...r, events: r.events.filter((e) => e.seq > since), docs: url.searchParams.has("docs") ? r.docs : {} } : null,
          pendingGate: pendingGate(o.repo, key, lane),
          killed: killInfo(o.repo, key) ?? null,
        });
      }
      if (req.method === "POST" && path === "/api/start") {
        const b = await readBody(req);
        const key = b.key, lane: Lane = b.lane === "plan" ? "plan" : "delivery", dryRun = b.dryRun === true, startOver = b.startOver === true;
        if (!isIssueKey(key)) return send(res, 400, { error: "Give an issue key like MYHLTH-10." });
        const running = jobs.get(key);
        if (running && running.exitCode === undefined) return send(res, 409, { error: `${key} is already running.` });
        if (dryRun && lane === "plan" && o.jira) {
          // A dry-run plan reads the epic from .agenticrig/issues/<KEY>.json, so it carries the real title.
          try {
            const item = await o.jira.getIssue(key);
            ensureHarnessDir(o.repo);
            const dir = join(harnessDir(o.repo), "issues");
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, `${key}.json`), JSON.stringify(item, null, 2));
          } catch (e) { log(`  console: could not read ${key} from Jira for the dry run (${e instanceof Error ? e.message : e})`); }
        }
        // The CLI refuses a mode change on an existing plan or run unless --start-over is given.
        const args = [lane === "plan" ? "plan" : "run", key, ...(dryRun ? ["--dry-run"] : []), ...(startOver ? ["--start-over"] : [])];
        const job: Job = { key, lane, lines: [], startedAt: new Date().toISOString(), exitCode: undefined, dryRun, child: undefined as unknown as ChildProcess };
        job.child = runCli(args, (l) => { job.lines.push(l); if (job.lines.length > 5000) job.lines.splice(0, 1000); });
        job.child.on("close", (code) => { job.exitCode = code; log(`  console: ${args.join(" ")} finished (${code})`); });
        jobs.set(key, job);
        log(`  console: started agenticrig ${args.join(" ")}`);
        return send(res, 202, { started: true, args: ["agenticrig", ...args] });
      }
      if (req.method === "POST" && path === "/api/approve") {
        const b = await readBody(req);
        const key = b.key, gate = String(b.gate ?? ""), by = String(b.by ?? "").trim().slice(0, 120), comment = String(b.comment ?? "").slice(0, 2000);
        if (!isIssueKey(key) || !/^[a-z]+$/.test(gate)) return send(res, 400, { error: "Give an issue key and a gate." });
        if (!by) return send(res, 400, { error: "Approvals carry a person's identity: give a name or email." });
        const given = Array.isArray(b.answers) ? (b.answers as unknown[]).slice(0, MAX_ANSWERS) : [];
        const answers: string[] = [];
        for (const a of given) {
          const { id, answer } = (a ?? {}) as { id?: unknown; answer?: unknown };
          const text = typeof answer === "string" ? answer.trim() : "";
          if (!text) continue;
          if (!isQuestionId(id) || text.length > MAX_ANSWER_CHARS) return send(res, 400, { error: "Answers need a question id from the gate and at most 2,000 characters each." });
          answers.push("--answer", `${id}=${text}`);
        }
        const args = ["approve", key, gate, "--by", by, ...(b.reject === true ? ["--reject", "--comment", comment || "Rejected in the web console."] : comment ? ["--comment", comment] : []), ...answers];
        const r = await runCliOnce(args);
        return send(res, r.code === 0 ? 200 : 409, { ok: r.code === 0, output: r.output });
      }
      if (req.method === "POST" && path === "/api/kill") {
        const b = await readBody(req);
        if (!isIssueKey(b.key)) return send(res, 400, { error: "Give an issue key." });
        const by = String(b.by ?? "").trim().slice(0, 120);
        const r = await runCliOnce(["kill", b.key, ...(by ? ["--by", by] : [])]);
        // The running plan or run aborts its agent and stops by itself within seconds; if it has not
        // stopped after KILL_GRACE_MS (stuck in a network call, say), the console ends the process.
        const job = jobs.get(b.key);
        if (job && job.exitCode === undefined) {
          const t = setTimeout(() => { if (job.exitCode === undefined) { job.lines.push("[console] still running after the kill switch: process stopped"); job.child.kill("SIGTERM"); } }, o.killGraceMs ?? 20_000);
          t.unref?.();
        }
        return send(res, r.code === 0 ? 200 : 500, { ok: r.code === 0, output: r.output });
      }
      if (req.method === "POST" && path === "/api/unkill") {
        const b = await readBody(req);
        const by = String(b.by ?? "").trim().slice(0, 120), reason = String(b.reason ?? "").trim().slice(0, 500);
        if (!isIssueKey(b.key)) return send(res, 400, { error: "Give an issue key." });
        if (!by) return send(res, 400, { error: "Clearing the kill switch carries a person's identity: give a name or email." });
        const r = await runCliOnce(["unkill", b.key, "--by", by, ...(reason ? ["--reason", reason] : [])]);
        return send(res, r.code === 0 ? 200 : 409, { ok: r.code === 0, output: r.output });
      }
      return send(res, 404, { error: "Not found." });
    } catch (e) {
      return send(res, 500, { error: e instanceof Error ? e.message : String(e) });
    }
  });

  await new Promise<void>((res) => server.listen(o.port ?? 4317, "127.0.0.1", res));
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/`, port, token, server,
    close: () => new Promise<void>((res) => { for (const j of jobs.values()) if (j.exitCode === undefined) j.child.kill(); server.close(() => res()); }),
  };
}

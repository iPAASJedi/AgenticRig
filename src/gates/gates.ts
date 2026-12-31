import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GateQuestion } from "./answers.js";
import { createInterface } from "node:readline/promises";
import type { GateId, RiskTier } from "../config/schema.js";

export interface GateRequest {
  issueKey: string;
  gate: GateId;
  tier: RiskTier;
  /** What the approver needs to decide, without opening the code. */
  summary: string;
  evidence: string[];
  /** Set for dry runs: the approver is looking at placeholder content from the offline agent. */
  dryRun?: boolean;
  /** Open questions the approver can answer with the decision. */
  questions?: GateQuestion[];
}

export interface GateDecision {
  status: "approved" | "rejected" | "pending";
  by?: string;
  at?: string;
  comment?: string;
  /** Answers to the gate's open questions (ids from the request's questions). */
  answers?: { id: string; answer: string }[];
}

export interface GateService {
  request(r: GateRequest): Promise<GateDecision>;
  /** Forget a recorded decision, so the next request asks again (after rework). */
  reset?(gate: GateId): void;
}

/** Where approvals for a run live: .agenticrig/runs/<KEY>/gates/<gate>.json */
export const gateFile = (runDir: string, gate: GateId) => join(runDir, "gates", `${gate}.json`);

/**
 * Asynchronous gate: writes a request file and returns "pending" until someone records a
 * decision with `agenticrig approve`. Works headless (CI, scheduled runs).
 */
export class FileGate implements GateService {
  constructor(private readonly runDir: string) {}

  async request(r: GateRequest): Promise<GateDecision> {
    const path = gateFile(this.runDir, r.gate);
    if (existsSync(path)) {
      const d = JSON.parse(readFileSync(path, "utf8")) as GateDecision & { request?: GateRequest };
      if (d.status !== "pending") return d;
    }
    mkdirSync(join(this.runDir, "gates"), { recursive: true });
    writeFileSync(path, JSON.stringify({ status: "pending", request: r }, null, 2));
    return { status: "pending" };
  }

  reset(gate: GateId): void {
    const path = gateFile(this.runDir, gate);
    if (existsSync(path)) writeFileSync(path, JSON.stringify({ status: "pending" }, null, 2));
  }

  /** Record a human decision. Separation of duties is enforced by the caller's identity check. */
  static decide(runDir: string, gate: GateId, d: Required<Pick<GateDecision, "status" | "by">> & { comment?: string; answers?: { id: string; answer: string }[] }): void {
    mkdirSync(join(runDir, "gates"), { recursive: true });
    // Keep the request beside the decision, so the run can match answers to the questions asked.
    const path = gateFile(runDir, gate);
    let request: GateRequest | undefined;
    try { request = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { request?: GateRequest }).request : undefined; } catch { request = undefined; }
    writeFileSync(path, JSON.stringify({ ...d, ...(d.answers?.length ? {} : { answers: undefined }), at: new Date().toISOString(), ...(request ? { request } : {}) }, null, 2));
  }

  /** The pending request for a gate, if any (questions, summary, evidence). */
  static pendingRequest(runDir: string, gate: GateId): GateRequest | undefined {
    const path = gateFile(runDir, gate);
    if (!existsSync(path)) return undefined;
    try { const d = JSON.parse(readFileSync(path, "utf8")) as { status?: string; request?: GateRequest }; return d.status === "pending" ? d.request : undefined; } catch { return undefined; }
  }
}

/** Terminal prompt for a developer running the harness locally. */
export class InteractiveGate implements GateService {
  constructor(private readonly approver: string) {}

  async request(r: GateRequest): Promise<GateDecision> {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log(`\n=== Gate: ${r.gate} for ${r.issueKey} (risk ${r.tier}) ===\n${r.summary}\nEvidence:\n${r.evidence.map((e) => `  - ${e}`).join("\n")}`);
      const a = (await rl.question("Approve? [y]es / [n]o / [l]ater: ")).trim().toLowerCase();
      const at = new Date().toISOString();
      if (!a.startsWith("y") && !a.startsWith("n")) return { status: "pending" };
      // Open questions: answer any you can (Enter skips one).
      const answers: { id: string; answer: string }[] = [];
      for (const q of r.questions ?? []) {
        const ans = (await rl.question(`${q.id} ${q.text}\n  Answer (Enter to skip): `)).trim();
        if (ans) answers.push({ id: q.id, answer: ans });
      }
      const extra = answers.length ? { answers } : {};
      if (a.startsWith("y")) return { status: "approved", by: this.approver, at, ...extra };
      return { status: "rejected", by: this.approver, at, comment: (await rl.question("What should change? ")).trim(), ...extra };
    } finally {
      rl.close();
    }
  }
}

/** Dry runs only: approves everything and says so in the evidence. */
export class AutoApproveGate implements GateService {
  async request(): Promise<GateDecision> {
    return { status: "approved", by: "auto-approve (dry run)", at: new Date().toISOString() };
  }
}

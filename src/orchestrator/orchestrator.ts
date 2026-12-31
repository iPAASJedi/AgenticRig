import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { allContentValidators, allProtectedPaths, allReadOnlyPaths, resolveAsset, rolePrompt, skillsFor, type LoadedConfig } from "../config/load.js";
import type { GateId, StageDef, StageId } from "../config/schema.js";
import type { AgentRunner } from "../agents/runner.js";
import { DEFAULT_OUTPUT_SCHEMA, STAGE_OUTPUT_SCHEMAS, type DesignOutput, type IntakeOutput, type ReviewOutput } from "../agents/outputs.js";
import { AuditLog } from "../evidence/audit.js";
import { traceabilityMarkdown, writeTraceability } from "../evidence/traceability.js";
import type { GateService } from "../gates/gates.js";
import type { StagePolicy } from "../guards/policy.js";
import { GitHubRepo } from "../integrations/github/client.js";
import { humanComments, type JiraClient, type WorkItem } from "../integrations/jira/client.js";
import { JIRA_READ_TOOLS, jiraMcpServer } from "../integrations/jira/mcp.js";
import { SECRET_SENSOR } from "../sensors/patterns.js";
import { changedFiles, forRework, runSensors, sensorFeedback, snapshot, type SensorResult } from "../sensors/runner.js";
import { checkDesign, specCriteria } from "./designCheck.js";
import { modelAccessError } from "../agents/modelErrors.js";
import { validationReport, type FailedAttempt } from "./validation.js";
import { redact } from "../guards/untrusted.js";
import { markdownToAdf } from "../integrations/jira/adf.js";
import type { ConfluenceClient } from "../integrations/confluence/client.js";
import { ConfluencePublisher, pageBody } from "../integrations/confluence/publisher.js";
import { describeHits, describeSignals, screenInputs } from "../guards/untrusted.js";
import { Budget, type BudgetLevel } from "../budget/budget.js";
import { currentUser, git } from "../util/exec.js";
import { gatesFor, maxTier, ruleTier } from "./risk.js";
import { artifactPaths, feedbackPrompt, taskPrompt } from "./prompt.js";
import { DRY_RUN_GATE_NOTE, archiveDir, modeMismatch, modeOf, recordedMode } from "./mode.js";
import { answerInputs, answersFeedback, mergeAnswers, openQuestions, recordAnswers, screenAnswers, type GateAnswer, type GateQuestion } from "../gates/answers.js";
import { ensureHarnessDir, killReason, killed, loadState, runDir, saveState, watchKill, type RunState } from "./state.js";
import { loadPlan } from "../planning/state.js";
import { buildDeliveryReport, deliveryReportMarkdown, fmtDuration, readAudit, repoReleases, saveReport, type GuardrailInputs, type Incident, type MemoryFacts } from "../reporting/delivery.js";
import { captureEpisodes, cleanDetail, errorCode } from "../memory/recorder.js";
import { memorySection, stageMemory, takeSnapshot } from "../memory/retrieve.js";
import { MEMORY_SEARCH_TOOL, memoryMcpServer } from "../memory/mcp.js";
import { memoryIsOff, MemoryStore } from "../memory/store.js";
import { expireDue } from "../memory/lessons.js";
import { countRun, reflect, syncPromotions } from "../memory/reflect.js";
import { memoryMetrics } from "../memory/admin.js";

export interface OrchestratorDeps {
  runner: AgentRunner;
  gate: GateService;
  jira?: JiraClient;
  github?: GitHubRepo;
  /** Target repository the agents work in. */
  repo: string;
  dryRun: boolean;
  log: (msg: string) => void;
  /** Confluence client; pages are published only when config.confluence.enabled. */
  confluence?: ConfluenceClient;
  /** Re-pin the run's memory snapshot (agenticrig run --refresh-memory); otherwise a resumed run keeps the one it started with. */
  refreshMemory?: string;
  /** --start-over: keep the existing run as evidence (renamed) and start again, in this run's mode. */
  startOver?: boolean;
  /** How to repeat --repo in messages, e.g. " --repo ../MyHealthApp". */
  repoFlag?: string;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
const sha = (p: string) => (existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : "");

/**
 * The orchestrator is ordinary code, not an LLM: it owns the order of stages, the gates,
 * retries, budgets and the kill switch. Each stage runs as one scoped agent session.
 */
/** The answers given with a decision, as lines for the Jira comment. */
const answersComment = (answers: GateAnswer[]): string[] =>
  answers.length ? ["Answers to open questions:", ...answers.map((a) => `- ${a.question} Answer: ${a.answer}`)] : [];

export class Orchestrator {
  private readonly cfg;
  private audit!: AuditLog;
  private budget!: Budget;

  constructor(private readonly lc: LoadedConfig, private readonly d: OrchestratorDeps) {
    this.cfg = lc.config;
  }

  private comment(key: string, text: string): Promise<void> {
    if (!this.d.jira || !this.cfg.jira.postComments || this.d.dryRun) return Promise.resolve();
    const { text: safe } = redact(text, this.sensorsAll());
    return this.d.jira.addComment(key, `[AgenticRig] ${safe}`).catch((e) => this.d.log(`  (Jira comment failed: ${e})`));
  }

  private transition(key: string, name?: string): Promise<void> {
    if (!this.d.jira || !name || this.d.dryRun) return Promise.resolve();
    return this.d.jira.transition(key, name).then((ok) => { if (!ok) this.d.log(`  (No Jira transition named "${name}")`); }).catch((e) => this.d.log(`  (Jira transition failed: ${e})`));
  }

  /**
   * Make a gate decision taken with `agenticrig approve` visible at once: audit entry, Jira comment and,
   * for an approval, the page status in Confluence. The next run continues from it (a rejection is
   * applied by that run, which sends the stage back with the comment).
   */
  async recordDecision(issueKey: string, gate: GateId, d: { status: "approved" | "rejected"; by: string; at: string; comment?: string; answers?: { id: string; answer: string }[] }): Promise<void> {
    const s = loadState(this.d.repo, issueKey);
    if (!s) return;
    this.audit = new AuditLog(join(runDir(this.d.repo, issueKey), "audit.jsonl"));
    this.audit.write({ type: "gate", runId: s.runId, gate, status: d.status, by: d.by, comment: d.comment, via: "approve" });
    const answered = this.takeAnswers(s, gate, d) ?? [];
    this.remember(s);
    const stage = this.cfg.stages.find((x) => x.gate === gate)?.id ?? gate;
    if (d.status === "approved") {
      s.gates[gate] = { status: "approved", by: d.by, at: d.at };
      s.reason = `Gate "${gate}" approved by ${d.by}. Continue with: agenticrig run ${issueKey}`;
      await this.comment(issueKey, [`Gate "${gate}" approved by ${d.by}. The run continues from ${stage} when it is next started.`, ...answersComment(answered)].join("\n"));
      const item = await this.workItem(issueKey);
      if (gate === "spec") await this.publishStory(s, item);
      if (gate === "design") await this.publishDesign(s);
      if (gate === "release") await this.publishDeliveryReport(s, item);
    } else {
      await this.comment(issueKey, [`Gate "${gate}" rejected by ${d.by}: ${d.comment ?? "(no comment)"}. The ${stage} stage will be reworked with this feedback when the run is next started.`, ...answersComment(answered)].join("\n"));
    }
    saveState(this.d.repo, s);
  }

  /**
   * Send a run back to an earlier stage after its gates were approved: that stage runs again with the
   * reason as feedback, every later stage that passed becomes stale (it runs again after it), and the
   * gates from that stage on are cleared, so each needs a fresh human decision. Nothing is deleted:
   * the branch, commits and pull request stay and are updated by the stages that run again.
   */
  async rework(issueKey: string, from: StageId, by: string, reason: string): Promise<RunState> {
    const s = loadState(this.d.repo, issueKey);
    if (!s) throw new Error(`No run for ${issueKey} in this repository. Start one with: agenticrig run ${issueKey}`);
    const idx = this.cfg.stages.findIndex((x) => x.id === from);
    if (idx < 0) throw new Error(`Unknown stage "${from}". Stages: ${this.cfg.stages.map((x) => x.id).join(", ")}`);
    this.audit = new AuditLog(join(runDir(this.d.repo, issueKey), "audit.jsonl"));
    const later = this.cfg.stages.slice(idx);
    const staled: StageId[] = [];
    for (const st of later) {
      const cur = s.stages[st.id];
      if (st.id === from) {
        s.stages[st.id] = { ...(cur ?? { attempts: 0, costUsd: 0 }), status: "pending", feedback: reason };
      } else if (cur?.status === "passed" || cur?.status === "failed") {
        cur.status = "stale";
        staled.push(st.id);
      }
      if (st.gate) {
        delete s.gates[st.gate as GateId];
        this.d.gate.reset?.(st.gate as GateId);
      }
    }
    if (s.pendingAfter && later.some((x) => x.id === s.pendingAfter)) delete s.pendingAfter;
    s.validationPosted = (s.validationPosted ?? []).filter((x) => !later.some((st) => st.id === x));
    s.rework = { from, by, reason, at: new Date().toISOString() };
    s.reworks = [...(s.reworks ?? []), { ...s.rework, costBefore: s.costUsd }];
    s.status = "changes-requested";
    s.reason = `Rework from ${from} requested by ${by}: ${reason}. Continue with: agenticrig run ${issueKey}`;
    this.audit.write({ type: "run.rework", runId: s.runId, from, by, reason, staled });
    this.remember(s);
    const gates = later.map((x) => x.gate).filter(Boolean);
    await this.comment(issueKey, `Rework requested by ${by} from the ${from} stage: ${reason}\nRuns again: ${[from, ...staled].join(", ")}. Gates that need a new decision: ${gates.join(", ") || "none"}. The branch and pull request are kept and updated.`);
    saveState(this.d.repo, s);
    return s;
  }

  /** Pack names with their plugin versions, so episodes can be judged stale after a pack upgrade. */
  private packVersions(): string[] {
    return this.lc.packPaths.map((dir, i) => {
      let v = "0";
      try { v = (JSON.parse(readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8")) as { version?: string }).version ?? "0"; } catch { /* no plugin.json */ }
      return `${this.lc.packs[i]?.name ?? dir.split("/").pop()}@${v}`;
    });
  }

  private sensorsAll() {
    return [SECRET_SENSOR, ...this.lc.packs.flatMap((p) => p.patternSensors)];
  }

  /** Memory is shown to agents only when it is enabled, not switched off with `agenticrig memory off`, and the run has a snapshot. */
  private memoryOn(s: RunState): boolean {
    return this.cfg.memory.enabled && !memoryIsOff(this.d.repo) && !!s.memory?.snapshot;
  }

  /**
   * Capture episodes from the run's audit records since the last capture. Model-free and never blocking:
   * a failure is audited as memory.capture_failed and the run goes on.
   */
  private remember(s: RunState): void {
    if (!this.cfg.memory.record || !this.audit) return;
    try {
      const gateStage = Object.fromEntries(this.cfg.stages.filter((x) => x.gate).map((x) => [x.gate as string, x.id]));
      captureEpisodes(this.d.repo, join(runDir(this.d.repo, s.issueKey), "audit.jsonl"),
        { issueKey: s.issueKey, runId: s.runId, tier: s.tier, packs: this.packVersions(), requestedBy: s.requestedBy, gateStage },
        this.cfg.memory, this.sensorsAll(), (id) => this.audit.write({ type: "memory.write", runId: s.runId, id }));
    } catch (e) {
      try { this.audit.write({ type: "memory.capture_failed", runId: s.runId, error: String(e).slice(0, 300) }); } catch { /* evidence dir gone */ }
    }
  }

  /** At run start: expire lessons, apply retention, pick up merged promotions, and pin the memory snapshot. */
  private async memoryStart(s: RunState): Promise<void> {
    const m = this.cfg.memory;
    if (!m.record && !m.enabled) return;
    try {
      const removed = new MemoryStore(this.d.repo).applyRetention();
      if (removed.length) this.audit.write({ type: "memory.retention", runId: s.runId, removed });
      if (!m.enabled) return;
      const expired = expireDue(this.d.repo);
      if (expired.length) this.d.log(`  Memory: lesson(s) expired, no longer shown: ${expired.join(", ")}`);
      if (!this.d.dryRun) await syncPromotions(this.d.repo, this.d.github, this.d.log);
      if (memoryIsOff(this.d.repo)) { this.d.log("  Memory is switched off (agenticrig memory on to resume): nothing is shown to agents."); return; }
      if (!s.memory?.snapshot || this.d.refreshMemory) {
        const snap = takeSnapshot(this.d.repo, m, s.memory?.snapshot ? this.d.refreshMemory : undefined);
        s.memory = { snapshot: snap, snapshots: [...(s.memory?.snapshots ?? []), ...(s.memory?.snapshot ? [s.memory.snapshot] : [])] };
        this.audit.write({ type: "memory.snapshot", runId: s.runId, ...snap });
        this.d.log(`  Memory: snapshot ${snap.indexHash.slice(0, 12)}, ${snap.lessons.length} active lesson(s)${snap.reason ? ` (refreshed: ${snap.reason})` : ""}`);
      }
    } catch (e) {
      this.audit.write({ type: "memory.start_failed", runId: s.runId, error: String(e).slice(0, 300) });
      this.d.log(`  (Memory not available for this run: ${e instanceof Error ? e.message : e})`);
    }
  }

  /** Count the finished run and, when memory.reflection.afterRuns is reached, propose lessons. Never fails the run. */
  private async reflectIfDue(): Promise<void> {
    const m = this.cfg.memory;
    if (!m.enabled || !m.record) return;
    try {
      if (!countRun(this.d.repo, m)) return;
      this.d.log("Reflection is due: looking for failures that keep repeating.");
      const r = await reflect({ lc: this.lc, repo: this.d.repo, runner: this.d.runner, jira: this.d.jira, sensors: this.sensorsAll(), dryRun: this.d.dryRun, log: this.d.log });
      if (r.proposed.length) this.d.log(`  ${r.proposed.length} lesson(s) proposed for review: agenticrig lessons list`);
    } catch (e) {
      this.d.log(`  (Reflection skipped: ${e instanceof Error ? e.message : e})`);
    }
  }

  private async workItem(key: string): Promise<WorkItem> {
    if (this.d.jira && !this.d.dryRun) {
      const item = await this.d.jira.getIssue(key);
      if (this.cfg.jira.readComments) {
        try {
          item.comments = humanComments(await this.d.jira.getComments(key), this.cfg.jira.maxComments);
        } catch (e) {
          this.d.log(`  (Could not read Jira comments on ${key}: ${e}. Continuing with the description only.)`);
        }
      }
      return item;
    }
    const local = join(this.d.repo, ".agenticrig", "issues", `${key}.json`);
    if (existsSync(local)) return JSON.parse(readFileSync(local, "utf8")) as WorkItem;
    return { key, summary: "Dry-run work item", description: "Add a request handler that returns success for valid requests and a validation error otherwise.", issueType: "Story", status: "To Do", labels: [], components: [], url: `local:${key}` };
  }

  private newState(item: WorkItem): RunState {
    const { tier, reasons } = ruleTier(item, this.cfg.risk);
    const now = new Date().toISOString();
    return {
      runId: `${item.key}-${now.replace(/[-:.TZ]/g, "").slice(0, 14)}`,
      issueKey: item.key, requestedBy: currentUser(this.d.repo), mode: modeOf(this.d.dryRun), status: "running", tier, tierReasons: reasons,
      baseRef: git(["rev-parse", "HEAD"], this.d.repo),
      branch: `${this.cfg.github.branchPrefix}${item.key}-${slug(item.summary)}`,
      stages: {}, gates: {}, filePlan: [], criteria: [], questions: [], costUsd: 0, startedAt: now, updatedAt: now,
    };
  }

  /** Change propagation: if the spec changed since intake passed, everything downstream is stale. */
  private propagateSpecChange(s: RunState): void {
    const intake = s.stages.intake;
    const now = sha(join(this.d.repo, artifactPaths(s.issueKey).spec));
    if (intake?.status === "passed" && intake.artifactHash && now && now !== intake.artifactHash) {
      this.d.log("Spec changed since intake: marking downstream stages and gates stale.");
      for (const st of this.cfg.stages) {
        if (st.id !== "intake" && s.stages[st.id]?.status === "passed") s.stages[st.id]!.status = "stale";
        if (st.gate) this.d.gate.reset?.(st.gate as GateId);
      }
      s.gates = {};
      intake.artifactHash = now;
      this.audit.write({ type: "run.spec-changed", runId: s.runId });
    }
  }

  private scope(st: StageDef, s: RunState): string[] {
    return st.writeScope.flatMap((g) => (g === "{plan}" ? s.filePlan : [g.replaceAll("{issue}", s.issueKey)]));
  }

  private policy(st: StageDef, s: RunState): StagePolicy {
    return {
      stage: st.id, cwd: this.d.repo, writeScope: this.scope(st, s), bashAllow: st.bashAllow,
      protectedPaths: allProtectedPaths(this.lc),
      contentSensors: [SECRET_SENSOR, ...this.lc.packs.flatMap((p) => p.patternSensors)],
      contentValidators: allContentValidators(this.lc),
      skills: skillsFor(this.lc, st.id).map((k) => k.qualified),
      // Tests are written before the code and judge it: the stages after the test stage may read them, never change them.
      denyWrite: [
        { globs: allReadOnlyPaths(this.lc), reason: "agent guidance and pipeline configuration (CLAUDE.md, prompts, packs, .claude, CI) are read-only for every agent. If the change needs it, say so; a person makes that change through a normal review." },
        ...(st.id === "build" ? [{ globs: this.cfg.stages.find((x) => x.id === "test")?.writeScope ?? [], reason: "tests are owned by the test stage and the build stage cannot change them. Make the code pass the test; if the test is wrong, say so in your summary." }] : []),
      ],
    };
  }

  private role(st: StageDef): string {
    return rolePrompt(this.lc, st.prompt);
  }

  /**
   * Input guardrail, before any model call: secrets or personal data in the work item stop the run
   * (inputScreening: block), and instruction-like text raises it to high risk so every gate applies.
   */
  private async screen(s: RunState, item: WorkItem): Promise<boolean> {
    const g = this.cfg.guardrails;
    const inputs = [
      { source: `jira:${item.key}`, text: [item.summary, item.description, item.labels.join(" "), item.components.join(" ")].join("\n") },
      ...(item.comments ?? []).map((c) => ({ source: `jira:${item.key}#comment-${c.id}`, text: c.text })),
      ...answerInputs(s.answers, s.issueKey),
    ];
    const f = screenInputs(inputs, [SECRET_SENSOR, ...this.lc.packs.flatMap((p) => p.patternSensors)]);
    this.audit.write({ type: "input.screened", runId: s.runId, mode: g.inputScreening, sources: inputs.length, hits: f.hits.length, signals: f.signals.length });
    if (f.signals.length) {
      this.audit.write({ type: "input.injection-signals", runId: s.runId, signals: f.signals });
      const reason = `input contains instruction-like text (${describeSignals(f.signals)}); every gate applies`;
      if (g.raiseRiskOnInjectionSignals && !s.tierReasons.includes(reason)) {
        s.tier = "high";
        s.tierReasons.push(reason);
        this.d.log(`  WARNING: ${reason}`);
      }
    }
    if (g.inputScreening === "off" || !f.hits.length) return true;
    this.audit.write({ type: g.inputScreening === "block" ? "input.blocked" : "input.warning", runId: s.runId, hits: f.hits });
    const what = describeHits(f.hits);
    if (g.inputScreening === "warn") { this.d.log(`  WARNING: possible sensitive data in the work item (${what}).`); return true; }
    s.status = "escalated";
    s.reason = `Not started: the work item may contain sensitive data (${what}). No model has seen it. Remove it or replace it with synthetic values, then run again.`;
    this.d.log(`BLOCKED: ${s.reason}`);
    await this.comment(item.key, `AgenticRig did not start: the issue text may contain sensitive data (${what}). Please remove it or replace it with synthetic values, then run again.`);
    return false;
  }

  private onBudget(level: BudgetLevel, s: RunState): void {
    if (level === "ok") return;
    const msg = `Budget ${level}: $${this.budget.spentUsd.toFixed(2)} of $${this.budget.limitUsd.toFixed(2)} used.`;
    this.d.log(`  ${msg}`);
    this.audit.write({ type: "budget", runId: s.runId, level, spentUsd: this.budget.spentUsd });
  }

  async run(issueKey: string): Promise<RunState> {
    const repo = this.d.repo;
    ensureHarnessDir(repo);
    const dir = runDir(repo, issueKey);
    const mode = modeOf(this.d.dryRun);
    // Mode is fixed at run start. Check before anything is written to this run's evidence.
    const existing = loadState(repo, issueKey);
    if (existing) {
      const had = recordedMode(existing, join(dir, "audit.jsonl"));
      if (this.d.startOver) {
        if (had !== "dry-run" && (existing.commit || existing.pullRequestUrl)) {
          throw new Error(`${issueKey}'s run already has ${existing.pullRequestUrl ? `a pull request (${existing.pullRequestUrl})` : `commit ${existing.commit!.slice(0, 12)} on ${existing.branch}`}. Use agenticrig rework ${issueKey} --from <stage> to send it back instead of starting over.`);
        }
        const kept = archiveDir(dir, had);
        this.d.log(`Started over: the previous run (${had ?? "mode unknown"}) is kept at ${kept}`);
        if (had === "dry-run") this.d.log("  The dry run's offline agent may have left placeholder files in the working tree: check git status before the live run commits.");
      } else {
        const mismatch = modeMismatch("run", issueKey, had, mode, this.d.repoFlag);
        if (mismatch) throw mismatch;
      }
    }
    this.audit = new AuditLog(join(dir, "audit.jsonl"));
    const item = await this.workItem(issueKey);
    let s = loadState(repo, issueKey);
    if (s && !s.mode) s.mode = mode; // older runs: record the (matching) mode from now on
    const fresh = !s;
    if (!s) s = this.newState(item);
    this.budget = new Budget(this.cfg.budgets.runUsd, this.cfg.budgets.consumptionTiers);
    this.budget.add(s.costUsd);
    if (s.status !== "done") s.status = "running";
    this.propagateSpecChange(s);
    if (s.status !== "done" && !(await this.screen(s, item))) return this.finish(s);

    if (fresh) {
      this.audit.write({ type: "run.start", runId: s.runId, issue: item.key, tier: s.tier, tierReasons: s.tierReasons, dryRun: this.d.dryRun, mode, ...(this.d.startOver ? { startedOver: true } : {}) });
      if (!this.d.dryRun) GitHubRepo.prepareBranch(repo, s.branch);
      await this.comment(issueKey, `Run ${s.runId} started on branch ${s.branch}. Risk tier from rules: ${s.tier}.`);
      await this.transition(issueKey, this.cfg.jira.transitions.start);
    }
    this.d.log(`Run ${s.runId} | ${item.key}: ${item.summary} | tier ${s.tier}${this.d.dryRun ? " | DRY RUN" : ""}`);
    if (s.status !== "done") await this.memoryStart(s);

    // Checked again before every step with effects: a resumed run with nothing left to run stops here too.
    if (killed(repo, issueKey)) return this.stop(s, "killed", killReason(repo, issueKey));
    const mcpServers: Record<string, McpServerConfig> = this.d.jira && !this.d.dryRun ? { jira: jiraMcpServer(this.d.jira, [SECRET_SENSOR, ...this.lc.packs.flatMap((p) => p.patternSensors)]) } : {};
    // Drift is judged against every scope already agreed: earlier stages, and work kept from a previous pass.
    // Harness-written planning documents (docs/agenticrig/<EPIC>/) are not agent drift; agents still cannot write there (write scope).
    const allowedScope: string[] = [".agenticrig/**", "docs/agenticrig/**"];
    for (const st of this.cfg.stages) {
      const prior = s.stages[st.id]?.status;
      if (prior === "passed" || prior === "stale") allowedScope.push(...this.scope(st, s));
    }

    for (const st of this.cfg.stages) {
      const cur = s.stages[st.id];
      allowedScope.push(...this.scope(st, s));
      if (cur?.status === "passed" || cur?.status === "skipped") {
        // Finish a post-stage step that failed last time (commit, push, pull request) before moving on.
        const owed = s.pendingAfter === st.id
          || (!this.d.dryRun && cur.status === "passed" && ((st.id === "build" && !s.commit) || (st.id === "review" && !!this.d.github && !s.pullRequestUrl)));
        // Report validation results the issue does not have yet (stages that passed before reporting was on).
        if (cur.status === "passed" && !s.validationPosted?.includes(st.id)) await this.postValidation(st.id, "passed", cur.attempts, cur.sensors ?? [], [], s);
        if (owed && killed(repo, issueKey)) return this.stop(s, "killed", killReason(repo, issueKey));
        if (owed && !(await this.afterStageSafely(st.id, s, item))) return this.finish(s);
        if (!(await this.checkGate(st, s, item))) return this.finish(s);
        continue;
      }
      if (st.skipForTiers.includes(s.tier)) {
        s.stages[st.id] = { status: "skipped", attempts: 0, costUsd: 0 };
        this.d.log(`- ${st.id}: skipped for ${s.tier} risk`);
        continue;
      }
      if (killed(repo, issueKey)) return this.stop(s, "killed", killReason(repo, issueKey));
      if (this.budget.level() === "breach") return this.stop(s, "budget-stopped", "Run budget exhausted.");

      const passed = await this.runStage(st, s, item, mcpServers, allowedScope);
      saveState(repo, s);
      this.remember(s);
      if (passed === "stop") return this.finish(s);
      if (!passed) {
        const after = s.status as RunState["status"]; // runStage may have stopped the run
        if (after === "killed" || after === "budget-stopped") return this.finish(s);
        return this.escalate(s, st.id);
      }
      // Set while the agent worked: stop before commit, push, pull request or publishing.
      if (killed(repo, issueKey)) return this.stop(s, "killed", killReason(repo, issueKey));
      if (!(await this.afterStageSafely(st.id, s, item))) return this.finish(s);
      if (!(await this.checkGate(st, s, item))) return this.finish(s);
    }

    s.status = "done";
    this.audit.write({ type: "run.done", runId: s.runId, costUsd: s.costUsd, pr: s.pullRequestUrl });
    await this.comment(issueKey, `Run complete. ${s.pullRequestUrl ? `Pull request: ${s.pullRequestUrl}. ` : ""}Merge is a human decision on the pull request. Cost: $${s.costUsd.toFixed(2)}.`);
    await this.transition(issueKey, this.cfg.jira.transitions.review);
    this.finish(s);
    await this.reflectIfDue();
    return s;
  }

  private async runStage(st: StageDef, s: RunState, item: WorkItem, mcpServers: Record<string, McpServerConfig>, allowedScope: string[]): Promise<boolean | "stop"> {
    const stage = (s.stages[st.id] ??= { status: "pending", attempts: 0, costUsd: 0 });
    const reworking = stage.status === "stale";
    const sensorDefs = reworking ? forRework(this.cfg.sensors) : this.cfg.sensors;
    const policy = this.policy(st, s);
    const role = this.role(st);
    const startSnapshot = snapshot(this.d.repo, s.baseRef);
    const skills = skillsFor(this.lc, st.id);
    // Memory for this stage, from the run's snapshot: lessons and known pitfalls, fenced, below the spec and the work item.
    let memoryText = "";
    let memoryRead: { type: string; runId: string; [k: string]: unknown } | undefined;
    const stageMcp: Record<string, McpServerConfig> = { ...mcpServers };
    const extraTools: string[] = ["intake", "discovery"].includes(st.id) && mcpServers.jira ? [...JIRA_READ_TOOLS] : [];
    if (this.memoryOn(s)) {
      const snap = s.memory!.snapshot;
      const scope = [...new Set([...policy.writeScope, ...s.filePlan])];
      const shown = memorySection(this.d.repo, st.id, snap, this.cfg.memory, scope, this.sensorsAll());
      memoryText = shown.text;
      const search = stageMemory(this.cfg.memory, st.id).search;
      if (search && !this.d.dryRun) {
        stageMcp.memory = memoryMcpServer({ repo: this.d.repo, runId: s.runId, stage: st.id, until: snap.at, audit: this.audit, sensors: this.sensorsAll(), detailMaxChars: this.cfg.memory.episodes.detailMaxChars });
        extraTools.push(MEMORY_SEARCH_TOOL);
      }
      memoryRead = { type: "memory.read", runId: s.runId, stage: st.id, snapshot: snap.indexHash, snapshotAt: snap.at, pitfalls: shown.pitfalls, lessons: shown.lessons, tokens: shown.tokens, sectionHash: shown.sectionHash, scope, search };
      if (shown.pitfalls.length || shown.lessons.length) this.d.log(`  memory: ${shown.pitfalls.length} pitfall(s), ${shown.lessons.length} lesson(s)${shown.lessons.length ? ` (${shown.lessons.join(", ")})` : ""}`);
    }
    let prompt = taskPrompt(st, item, s, policy.writeScope, skills, memoryText);
    if (memoryRead) this.audit.write({ ...memoryRead, promptTokens: Math.ceil(prompt.length / 4) });
    const history: FailedAttempt[] = [];
    let resume: string | undefined;
    stage.attempts = 0;
    this.d.log(`- ${st.id}: started (write scope: ${policy.writeScope.join(", ") || "read-only"})`);

    for (let attempt = 1; attempt <= this.cfg.budgets.maxAttemptsPerStage; attempt++) {
      if (killed(this.d.repo, s.issueKey)) { s.status = "killed"; s.reason = killReason(this.d.repo, s.issueKey); this.audit.write({ type: "run.killed", runId: s.runId, stage: st.id, attempt, reason: s.reason }); return false; }
      stage.attempts = attempt;
      this.audit.write({ type: "stage.attempt", runId: s.runId, stage: st.id, attempt });
      // The kill switch aborts this agent session within a second or so, not only the next attempt.
      const abort = new AbortController();
      const unwatch = watchKill(this.d.repo, s.issueKey, abort);
      const res = await this.d.runner.run({
        runId: s.runId, stage: st, role, prompt, cwd: this.d.repo,
        model: st.model ?? this.cfg.models.default,
        maxBudgetUsd: Math.max(0.01, this.budget.remainingUsd()),
        policy, audit: this.audit,
        outputSchema: STAGE_OUTPUT_SCHEMAS[st.id] ?? DEFAULT_OUTPUT_SCHEMA,
        resumeSessionId: resume,
        extraAllowedTools: extraTools,
        mcpServers: stageMcp, pluginPaths: this.lc.packPaths, skills: skills.map((k) => k.qualified), abort,
      }).finally(unwatch);
      stage.costUsd += res.costUsd;
      s.costUsd += res.costUsd;
      if (abort.signal.aborted || killed(this.d.repo, s.issueKey)) {
        stage.status = "pending";
        s.status = "killed";
        s.reason = killReason(this.d.repo, s.issueKey);
        this.audit.write({ type: "run.killed", runId: s.runId, stage: st.id, attempt, during: true, reason: s.reason });
        this.d.log(`STOPPED: ${st.id} attempt ${attempt} was ${abort.signal.aborted ? "aborted" : "discarded"}: ${s.reason}`);
        return false;
      }
      stage.sessionId = res.sessionId;
      stage.denials = [...(stage.denials ?? []), ...res.denials];
      stage.skillsUsed = [...new Set([...(stage.skillsUsed ?? []), ...(res.skillsUsed ?? [])])];
      this.onBudget(this.budget.add(res.costUsd), s);
      if (this.budget.level() === "breach") { s.status = "budget-stopped"; s.reason = "Run budget exhausted."; return false; }
      const access = modelAccessError(res.error);
      if (access) {
        // Retrying cannot fix the key, workspace, billing or model: stop now, and leave the stage ready to run again.
        stage.status = "pending";
        s.status = "escalated";
        s.reason = `Model access: ${access} (API said: ${res.error!.replace(/^Error: /, "").slice(0, 200)})`;
        this.audit.write({ type: "model.access-error", runId: s.runId, stage: st.id, attempt, error: res.error!.slice(0, 300) });
        this.d.log(`STOPPED: ${s.reason}\nFix it, then run the same command again: the run resumes at ${st.id}.`);
        return "stop";
      }

      if (res.denials.length) this.d.log(`  attempt ${attempt}: guard blocked ${res.denials.length} action(s): ${res.denials[0].reason.split("\n")[0]}`);
      this.applyOutputs(st.id, s, res.structured);

      const sensorNames = st.sensors.filter((n) => !(this.d.dryRun && this.cfg.sensors[n]?.type === "command"));
      const sensors = await runSensors(sensorNames, sensorDefs, {
        cwd: this.d.repo, issueKey: s.issueKey, baseRef: s.baseRef, allowedScope,
        packSensors: this.lc.packs.flatMap((p) => p.patternSensors),
        packSensorRunners: this.lc.packSensors,
        stageScope: policy.writeScope, stageSnapshot: startSnapshot,
        sandbox: this.cfg.guardrails.sandbox, envAllow: this.cfg.guardrails.agentEnvAllow,
      });
      if (st.id === "design" && res.ok) {
        const problems = checkDesign(res.structured as DesignOutput, {
          cwd: this.d.repo, designPath: artifactPaths(s.issueKey).design, criteria: specCriteria(this.d.repo, s.issueKey, s.criteria.map((c) => c.id)),
          protectedPaths: allProtectedPaths(this.lc), testScope: this.cfg.stages.find((x) => x.id === "test")?.writeScope ?? [], readOnlyPaths: allReadOnlyPaths(this.lc),
        });
        sensors.results.push({ name: "design-contract", ok: problems.length === 0, optional: false, details: problems.map((x) => `- ${x}`).join("\n") });
        sensors.ok &&= problems.length === 0;
      }
      stage.sensors = sensors.results;
      const failures = sensors.results.filter((r) => !r.ok && !r.optional).map((r) => ({ name: r.name, code: errorCode(r.details), line: cleanDetail(r.details, this.sensorsAll(), this.cfg.memory.episodes.detailMaxChars) }));
      this.audit.write({ type: "stage.sensors", runId: s.runId, stage: st.id, attempt, skillsUsed: res.skillsUsed ?? [], ok: sensors.ok && res.ok, results: sensors.results.map((r) => ({ name: r.name, ok: r.ok })), ...(failures.length ? { failures } : {}), agentError: res.error });

      if (res.ok && sensors.ok) {
        stage.status = "passed";
        stage.summary = (res.structured as { summary?: string } | undefined)?.summary;
        stage.feedback = undefined;
        if (st.id === "intake") stage.artifactHash = sha(join(this.d.repo, artifactPaths(s.issueKey).spec));
        await this.postValidation(st.id, "passed", attempt, sensors.results, history, s);
        this.d.log(`  ${st.id}: passed on attempt ${attempt} ($${stage.costUsd.toFixed(2)})${stage.skillsUsed?.length ? `, skills: ${stage.skillsUsed.join(", ")}` : ""}`);
        return true;
      }
      history.push({ attempt, failed: sensors.results.filter((r) => !r.ok && !r.optional), agentError: res.error, denials: res.denials.length });
      const failed = sensors.results.filter((r) => !r.ok && !r.optional).map((r) => r.name);
      this.d.log(`  attempt ${attempt}: not done${res.error ? ` (agent: ${res.error})` : ""}${failed.length ? ` (sensors: ${failed.join(", ")})` : ""}`);
      prompt = feedbackPrompt(sensorFeedback(sensors.results) + (res.error ? `\n\nAgent session ended with: ${res.error}` : ""), res.denials);
      resume = res.sessionId;
    }
    stage.status = "failed";
    await this.postValidation(st.id, "failed", history.length, stage.sensors ?? [], history, s);
    return false;
  }

  /** Validation results on the Jira issue, for a stage that passed or failed. Redacted like any other output. */
  private async postValidation(stage: StageId, outcome: "passed" | "failed", attempts: number, results: SensorResult[], history: FailedAttempt[], s: RunState): Promise<void> {
    if (!this.cfg.jira.validationComments || !this.d.jira || this.d.dryRun || !this.cfg.jira.postComments) return;
    const report = validationReport({ stage, outcome, attempts, maxAttempts: this.cfg.budgets.maxAttemptsPerStage, results, history, runId: s.runId });
    const { text } = redact(report, [SECRET_SENSOR, ...this.lc.packs.flatMap((p) => p.patternSensors)]);
    try {
      await this.d.jira.addComment(s.issueKey, markdownToAdf(text));
      s.validationPosted = [...new Set([...(s.validationPosted ?? []), stage])];
      this.audit.write({ type: "jira.validation-comment", runId: s.runId, stage, outcome });
    } catch (e) {
      this.d.log(`  (Jira validation comment failed: ${e})`);
    }
  }

  private applyOutputs(stage: StageId, s: RunState, out: unknown): void {
    if (!out || typeof out !== "object") return;
    if (stage === "intake") {
      const o = out as IntakeOutput;
      const tier = maxTier(s.tier, o.riskTier);
      if (tier !== s.tier) s.tierReasons.push(`intake agent -> ${o.riskTier}: ${o.riskReason}`);
      s.tier = tier;
      s.criteria = o.criteria.map((c) => ({ id: c.id, criterion: c.text, tests: [], covered: false }));
      s.questions = o.questions;
    }
    if (stage === "design") {
      const d = out as DesignOutput;
      s.filePlan = d.filePlan;
      s.questions = [...s.questions.filter((q) => !q.startsWith("Design: ")), ...(d.openQuestions ?? []).map((q) => `Design: ${q}`)];
    }
    if (stage === "review") s.criteria = (out as ReviewOutput).criteria;
  }

  private publisher(s: RunState): ConfluencePublisher {
    return new ConfluencePublisher(this.cfg.confluence, {
      client: this.d.confluence, jira: this.d.jira, jiraBaseUrl: this.cfg.jira.baseUrl, dryRun: this.d.dryRun,
      sensors: [SECRET_SENSOR, ...this.lc.packs.flatMap((p) => p.patternSensors)], audit: this.audit, runId: s.runId,
      evidenceDir: runDir(this.d.repo, s.issueKey), log: this.d.log,
    });
  }

  /** Where a page stands relative to its gate, for the status line at the top of the page. */
  private gateStatus(s: RunState, gate: GateId, what: string): string {
    const g = s.gates[gate];
    if (g?.status === "approved") return `${what} approved at the ${gate} gate by ${g.by} on ${g.at?.slice(0, 10)}.`;
    if (!gatesFor(s.tier, this.cfg.gates).includes(gate)) return `${what} passed the harness checks; no ${gate} gate applies at ${s.tier} risk.`;
    return `${what} proposed by AgenticRig, risk ${s.tier}. Awaiting approval at the ${gate} gate.`;
  }

  /** Story page: the approved spec. Updates the page planning created for this story, if there is one. */
  private async publishStory(s: RunState, item: WorkItem): Promise<void> {
    const pub = this.publisher(s);
    if (!pub.enabled("story")) return;
    const spec = join(this.d.repo, artifactPaths(s.issueKey).spec);
    if (!existsSync(spec)) return;
    const page = await pub.publish({
      kind: "story", issueKey: s.issueKey, title: `${s.issueKey}: ${item.summary}`, status: this.gateStatus(s, "spec", "Specification"),
      source: artifactPaths(s.issueKey).spec, markdown: pageBody(readFileSync(spec, "utf8")), linkTo: [s.issueKey], known: s.confluence?.story,
    });
    if (page) s.confluence = { ...s.confluence, story: page };
  }

  /** Discovery page: what the existing system does, as a child of the story page. */
  private async publishDiscovery(s: RunState): Promise<void> {
    const pub = this.publisher(s);
    const path = artifactPaths(s.issueKey).discovery;
    if (!pub.enabled("discovery") || !existsSync(join(this.d.repo, path))) return;
    const st = s.stages.discovery;
    const page = await pub.publish({
      kind: "discovery", issueKey: s.issueKey, title: `${s.issueKey}: Discovery`, source: path,
      status: `Discovery notes, checked by the harness${st?.status === "passed" ? "" : " (stage not finished)"}. No gate of its own: the design builds on them and is approved at the design gate.`,
      markdown: pageBody(readFileSync(join(this.d.repo, path), "utf8")), parentId: s.confluence?.story?.id, linkTo: [s.issueKey], known: s.confluence?.discovery,
    });
    if (page) s.confluence = { ...s.confluence, discovery: page };
  }

  /** ADR files this run wrote or the design names: files under docs/adr/ changed since the run's base, plus those design.md references. */
  private adrFiles(s: RunState): string[] {
    const design = join(this.d.repo, artifactPaths(s.issueKey).design);
    const named = existsSync(design) ? readFileSync(design, "utf8").match(/docs\/adr\/[\w.-]+\.md/g) ?? [] : [];
    let changed: string[] = [];
    try { changed = changedFiles(this.d.repo, s.baseRef).filter((f) => f.status !== "D" && /^docs\/adr\/[^/]+\.md$/.test(f.path)).map((f) => f.path); } catch { /* not a git repo */ }
    return [...new Set([...changed, ...named])].filter((a) => existsSync(join(this.d.repo, a))).sort();
  }

  /** "docs/adr/0001-three-outcome-matching.md" with "# 1. Three-outcome matching" -> "ADR-0001: Three-outcome matching". */
  private adrTitle(path: string): string {
    const file = path.split("/").pop()!.replace(/\.md$/, "");
    const num = file.match(/^(\d+)/)?.[1] ?? "";
    const h1 = readFileSync(join(this.d.repo, path), "utf8").match(/^#\s+(.+)$/m)?.[1] ?? file.replace(/^\d+-/, "").replace(/-/g, " ");
    const name = h1.replace(/^(ADR[-\s]*)?\d+[.:)\s-]*\s*/i, "").trim();
    const prefix = this.cfg.confluence?.adrTitlePrefix ? `${this.cfg.confluence.adrTitlePrefix} ` : "";
    return `${prefix}ADR-${num.padStart(4, "0")}: ${name.charAt(0).toUpperCase()}${name.slice(1)}`;
  }

  /** One page per ADR, under the design page (or confluence.adrParentPageId for a single ADR log). */
  private async publishAdrs(s: RunState, adrs: string[]): Promise<void> {
    const pub = this.publisher(s);
    if (!pub.enabled("adr")) return;
    for (const a of adrs) {
      const text = readFileSync(join(this.d.repo, a), "utf8");
      const fileStatus = text.match(/^\s*\**Status\**:?\**\s*(\w+)/im)?.[1];
      const page = await pub.publish({
        kind: "adr", issueKey: s.issueKey, registryId: a.split("/").pop()!.replace(/\.md$/, ""), title: this.adrTitle(a),
        status: `${this.gateStatus(s, "design", "Decision")}${fileStatus ? ` Status in the file: ${fileStatus}.` : ""} Recorded by ${s.issueKey}.`,
        source: a, markdown: pageBody(text), parentId: this.cfg.confluence?.adrParentPageId ?? s.confluence?.design?.id, linkTo: [s.issueKey], known: s.confluence?.adrs?.[a],
      });
      if (page) s.confluence = { ...s.confluence, adrs: { ...s.confluence?.adrs, [a]: page } };
    }
  }

  /**
   * Architecture page: the blueprint, with its ADRs as linked child pages (or inline when ADR pages are off).
   * When an ADR page is new, the design page is published once more so its links point at it.
   */
  private async publishDesign(s: RunState): Promise<void> {
    const pub = this.publisher(s);
    if (!pub.enabled("design")) return;
    const path = artifactPaths(s.issueKey).design;
    if (!existsSync(join(this.d.repo, path))) return;
    const design = readFileSync(join(this.d.repo, path), "utf8");
    const adrs = this.adrFiles(s);
    const adrPages = pub.enabled("adr");
    const body = () => [pageBody(design), ...(adrs.length ? ["", "## Architecture decision records", ""] : []),
      ...(adrPages
        ? adrs.map((a) => { const ref = s.confluence?.adrs?.[a]; return ref ? `- [${this.adrTitle(a)}](${ref.url})` : `- ${this.adrTitle(a)} (\`${a}\`)`; })
        : adrs.flatMap((a) => [`### ${a}`, "", pageBody(readFileSync(join(this.d.repo, a), "utf8"), 2), ""]))].join("\n");
    const publishPage = () => pub.publish({
      kind: "design", issueKey: s.issueKey, title: `${s.issueKey}: Solution design`, status: this.gateStatus(s, "design", "Design"),
      source: [path, ...adrs].join(", "), markdown: body(), parentId: s.confluence?.story?.id, linkTo: [s.issueKey], known: s.confluence?.design,
    });
    let page = await publishPage();
    if (page) s.confluence = { ...s.confluence, design: page };
    if (!adrPages || !adrs.length) return;
    const before = new Set(Object.keys(s.confluence?.adrs ?? {}));
    await this.publishAdrs(s, adrs);
    if (page && adrs.some((a) => !before.has(a) && s.confluence?.adrs?.[a])) {
      page = await publishPage();
      if (page) s.confluence = { ...s.confluence, design: page };
    }
  }

  /** Publish every page the run's artifacts support, e.g. after enabling a page kind mid-run: `agenticrig publish <KEY>`. */
  async publishAll(issueKey: string): Promise<RunState | null> {
    const s = loadState(this.d.repo, issueKey);
    if (!s) return null;
    this.audit = new AuditLog(join(runDir(this.d.repo, issueKey), "audit.jsonl"));
    const item = await this.workItem(issueKey);
    await this.publishStory(s, item);
    await this.publishDiscovery(s);
    await this.publishDesign(s);
    if (s.gates.release?.status === "approved") await this.publishDeliveryReport(s, item);
    saveState(this.d.repo, s);
    return s;
  }

  /** Build (and publish, where Confluence is on) the delivery report now, whatever the release gate's state: `agenticrig report <KEY>`. */
  async deliveryReport(issueKey: string): Promise<{ state: RunState; markdownPath: string } | null> {
    const s = loadState(this.d.repo, issueKey);
    if (!s) return null;
    this.audit = new AuditLog(join(runDir(this.d.repo, issueKey), "audit.jsonl"));
    await this.publishDeliveryReport(s, await this.workItem(issueKey), true);
    saveState(this.d.repo, s);
    return { state: s, markdownPath: join(runDir(this.d.repo, issueKey), "delivery-report.md") };
  }

  /** The guardrails in force for this run, for the delivery report. */
  private guardrailFacts(s: RunState): GuardrailInputs {
    const g = this.cfg.guardrails;
    const notes = join(this.d.repo, artifactPaths(s.issueKey).releaseNotes);
    return {
      inputScreening: g.inputScreening, raiseRiskOnInjectionSignals: g.raiseRiskOnInjectionSignals,
      gatesForTier: gatesFor(s.tier, this.cfg.gates),
      readOnlyPaths: allReadOnlyPaths(this.lc).length, protectedPaths: allProtectedPaths(this.lc).length,
      patternSensors: this.lc.packs.flatMap((p) => p.patternSensors.map((x) => x.name)),
      contentValidators: this.lc.contentValidators.map(({ id, label, category, description }) => ({ id, label, category, description })),
      runtime: this.lc.packs.flatMap((p) => p.runtimeGuardrails.map((r) => ({ ...r, pack: p.name }))),
      auditChain: AuditLog.verify(join(runDir(this.d.repo, s.issueKey), "audit.jsonl")),
      releaseNotes: existsSync(notes) ? readFileSync(notes, "utf8") : undefined,
      memory: this.memoryFacts(s),
    };
  }

  /** What memory did for this run, for the delivery report. */
  private memoryFacts(s: RunState): MemoryFacts | undefined {
    const m = this.cfg.memory;
    if (!m.enabled && !m.record) return undefined;
    const audit = readAudit(join(runDir(this.d.repo, s.issueKey), "audit.jsonl"));
    const reads = audit.filter((r) => r.type === "memory.read");
    const eps = new MemoryStore(this.d.repo).allEpisodes().filter((e) => e.runId === s.runId);
    let pitfalls = 0, recurred = 0;
    for (const r of reads) {
      for (const p of (r.pitfalls as { signature: string }[] | undefined) ?? []) {
        pitfalls++;
        if (eps.some((e) => e.stage === r.stage && e.signature === p.signature && e.at > r.at)) recurred++;
      }
    }
    const since = new Date(Date.now() - this.cfg.reporting.windowDays * 86_400_000).toISOString();
    const mm = memoryMetrics(this.d.repo, since);
    return {
      enabled: m.enabled, off: memoryIsOff(this.d.repo), snapshot: s.memory?.snapshot.indexHash, pitfallsShown: pitfalls,
      lessonsShown: [...new Set(reads.flatMap((r) => (r.lessons as string[] | undefined) ?? []))], recurred,
      recorded: audit.filter((r) => r.type === "memory.write").length, windowDays: this.cfg.reporting.windowDays,
      lessonsProposed: mm.lessonsProposed, lessonsApproved: mm.lessonsApproved, lessonsRejected: mm.lessonsRejected,
    };
  }

  /** Commits on the run's branch since it started, oldest first. */
  private branchCommits(s: RunState): { sha: string; at: string }[] {
    try {
      const out = git(["log", "--reverse", "--format=%H %cI", `${s.baseRef}..${s.branch}`], this.d.repo);
      return out ? out.split("\n").map((l) => { const [sha, at] = l.split(" "); return { sha, at: new Date(at).toISOString() }; }) : [];
    } catch {
      return [];
    }
  }

  /** The story's share of its epic's planning cost, when AgenticRig planned it. */
  private planningShare(issueKey: string): { epicKey: string; costUsd: number; stories: number } | undefined {
    const dir = join(this.d.repo, ".agenticrig", "plans");
    if (!existsSync(dir)) return undefined;
    for (const epic of readdirSync(dir)) {
      const p = loadPlan(this.d.repo, epic);
      const keys = Object.values(p?.published?.stories ?? {});
      if (p && keys.includes(issueKey)) return { epicKey: p.epicKey, costUsd: p.costUsd, stories: keys.length };
    }
    return undefined;
  }

  /**
   * Delivery report at release approval: DORA metrics for the change and the repository, time per stage
   * and gate, and the end-to-end cost. Saved as evidence, published to Confluence under the story page and
   * linked from the issue. Never blocks the run: a failure is logged and audited.
   */
  private async publishDeliveryReport(s: RunState, item: WorkItem, force = false): Promise<void> {
    const rc = this.cfg.reporting;
    if (!rc.deliveryReport && !force) return;
    try {
      const dir = runDir(this.d.repo, s.issueKey);
      const releases = repoReleases(this.d.repo);
      let incidents: Record<string, Incident[]> | undefined;
      if (rc.incidentJql && this.d.jira && !this.d.dryRun) {
        incidents = {};
        for (const key of [...new Set([...releases.map((r) => r.issueKey), s.issueKey])]) {
          incidents[key] = await this.d.jira.searchIssueDates(rc.incidentJql.replaceAll("{key}", key));
        }
      }
      const report = buildDeliveryReport({
        state: s, audit: readAudit(join(dir, "audit.jsonl")), item, commits: this.branchCommits(s), releases,
        planning: this.planningShare(s.issueKey), incidents, stages: this.cfg.stages.map((x) => x.id),
        runBudgetUsd: this.cfg.budgets.runUsd, cfg: rc, now: new Date().toISOString(),
        guardrails: this.guardrailFacts(s),
      });
      const md = deliveryReportMarkdown(report, item, { prUrl: s.pullRequestUrl, storyPage: s.confluence?.story?.url, designPage: s.confluence?.design?.url });
      saveReport(dir, report, md);
      s.deliveryReport = { ...s.deliveryReport, at: new Date().toISOString(), json: join(".agenticrig", "runs", s.issueKey, "delivery-report.json") };
      this.audit.write({ type: "report.delivery", runId: s.runId, elapsedHours: report.elapsedHours, changeLeadTimeHours: report.changeLeadTimeHours, modelUsd: report.cost.modelUsd, totalUsd: report.cost.totalUsd });
      this.d.log(`  Delivery report: ${fmtDuration(report.elapsedHours)} end to end, ${fmtDuration(report.agentHours)} agent time, $${report.cost.totalUsd.toFixed(2)} (${join(".agenticrig", "runs", s.issueKey, "delivery-report.md")})`);
      const page = await this.publisher(s).publish({
        kind: "report", issueKey: s.issueKey, title: `${s.issueKey}: Delivery report`,
        status: s.gates.release?.status === "approved" ? `Release approved by ${s.gates.release.by} on ${s.gates.release.at?.slice(0, 10)}. Figures as of that approval.` : "Interim report: the release gate is not approved yet.",
        source: `.agenticrig/runs/${s.issueKey}/delivery-report.json`, markdown: pageBody(md), parentId: s.confluence?.story?.id, linkTo: [s.issueKey], known: s.deliveryReport?.page,
      });
      if (page) s.deliveryReport.page = page;
      await this.comment(s.issueKey, `Delivery report: ${fmtDuration(report.elapsedHours)} from run start to release approval (agents ${fmtDuration(report.agentHours)}, waiting for gate decisions ${fmtDuration(report.gateWaitHours)}). Change lead time ${fmtDuration(report.changeLeadTimeHours)}. Model cost $${report.cost.modelUsd.toFixed(2)}, end to end $${report.cost.totalUsd.toFixed(2)}.${page ? ` Report: ${page.url}` : ""}`);
    } catch (e) {
      this.audit.write({ type: "report.failed", runId: s.runId, error: String(e).slice(0, 300) });
      this.d.log(`  (Delivery report not written: ${e instanceof Error ? e.message : e})`);
    }
  }

  /** Run the post-stage step; on failure keep the stage passed, record what is owed, and stop with a clear reason. */
  private async afterStageSafely(stage: StageId, s: RunState, item: WorkItem): Promise<boolean> {
    try {
      await this.afterStage(stage, s, item);
      if (s.pendingAfter === stage) {
        delete s.pendingAfter;
        this.audit.write({ type: "stage.after-done", runId: s.runId, stage });
      }
      saveState(this.d.repo, s);
      return true;
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).split("\n").slice(0, 3).join(" ").trim().replace(/\.+$/, "");
      s.pendingAfter = stage;
      s.status = "escalated";
      s.reason = `The ${stage} stage passed, but the step after it (${stage === "build" ? "commit" : stage === "review" ? "commit, push and pull request" : stage === "release" ? "commit and push of the release notes" : "publishing"}) failed: ${msg}. Fix the cause and run again: only that step is retried.`;
      this.audit.write({ type: "stage.after-failed", runId: s.runId, stage, error: msg.slice(0, 300) });
      this.d.log(`STOPPED: ${s.reason}`);
      return false;
    }
  }

  private async afterStage(stage: StageId, s: RunState, item: WorkItem): Promise<void> {
    if (stage === "intake") await this.publishStory(s, item);
    if (stage === "discovery") await this.publishDiscovery(s);
    if (stage === "design") await this.publishDesign(s);
    if (stage === "build" && !this.d.dryRun) {
      const commit = GitHubRepo.commitAll(this.d.repo, `${s.issueKey}: ${item.summary}\n\nGenerated by AgenticRig run ${s.runId}.`);
      if (commit) s.commit = commit;
    }
    if (stage === "review") {
      const tr = {
        issueKey: s.issueKey, specPath: artifactPaths(s.issueKey).spec, commit: s.commit, pullRequestUrl: s.pullRequestUrl,
        approvals: Object.entries(s.gates).filter(([, g]) => g?.status === "approved").map(([gate, g]) => ({ gate, by: g!.by ?? "", at: g!.at ?? "" })),
        criteria: s.criteria,
      };
      const csv = join(runDir(this.d.repo, s.issueKey), "traceability.csv");
      const { uncovered } = writeTraceability(csv, tr);
      this.audit.write({ type: "evidence.traceability", runId: s.runId, path: csv, uncovered });
      if (!this.d.dryRun && this.d.github) {
        GitHubRepo.commitAll(this.d.repo, `${s.issueKey}: review evidence`);
        GitHubRepo.push(this.d.repo, s.branch);
        const rawTitle = `${s.issueKey}: ${item.summary}`;
        const rawBody = [`Jira: ${item.url}`, `Risk tier: ${s.tier} (${s.tierReasons.join("; ")})`, "", ...(s.confluence?.design || s.confluence?.story ? [[s.confluence.story ? `Story: ${s.confluence.story.url}` : "", s.confluence.design ? `Solution design: ${s.confluence.design.url}` : ""].filter(Boolean).join(" | "), ""] : []), "## Acceptance criteria coverage", traceabilityMarkdown(tr), "", ...(s.stages.review?.summary ? ["## Independent review", s.stages.review.summary, ""] : []), `Run ${s.runId}, cost $${s.costUsd.toFixed(2)}. Merge is a human gate.`].join("\n");
        const pr = await this.d.github.openPullRequest({
          head: s.branch, base: this.cfg.project.defaultBranch, draft: this.cfg.github.draftPullRequests,
          title: redact(rawTitle, this.sensorsAll()).text,
          body: redact(rawBody, this.sensorsAll()).text,
        });
        s.pullRequestUrl = pr.url;
        this.d.log(pr.created ? `  Pull request opened: ${pr.url}` : pr.updated ? `  Pull request updated: ${pr.url}` : `  Push done. Pull request: ${pr.url}`);
      }
      await this.comment(s.issueKey, `Review complete. ${uncovered.length ? `Uncovered criteria: ${uncovered.join(", ")}.` : "Every acceptance criterion has a test."}\n${traceabilityMarkdown(tr)}`);
    }
    if (stage === "release" && !this.d.dryRun) {
      // The release notes belong in the pull request the release approver merges, like the spec and design.
      const commit = GitHubRepo.commitAll(this.d.repo, `${s.issueKey}: release notes\n\nGenerated by AgenticRig run ${s.runId}.`);
      if (commit && this.d.github && s.pullRequestUrl) {
        GitHubRepo.push(this.d.repo, s.branch);
        this.d.log(`  Release notes committed (${commit.slice(0, 7)}) and pushed to ${s.pullRequestUrl}`);
      } else if (commit) {
        this.d.log(`  Release notes committed (${commit.slice(0, 7)}).`);
      }
    }
  }

  /** Returns false when the run must pause or stop at this gate. */
  private async checkGate(st: StageDef, s: RunState, item: WorkItem): Promise<boolean> {
    const gate = st.gate as GateId | undefined;
    if (!gate || !gatesFor(s.tier, this.cfg.gates).includes(gate)) return true;
    if (s.gates[gate]?.status === "approved") return true;
    // No decision is taken, or acted on, while the kill switch is set.
    if (killed(this.d.repo, s.issueKey)) { this.stop(s, "killed", killReason(this.d.repo, s.issueKey)); return false; }
    const a = artifactPaths(s.issueKey);
    const summary = [
      this.d.dryRun ? DRY_RUN_GATE_NOTE : "",
      `${item.key}: ${item.summary}`,
      `Stage "${st.id}" passed all sensors. ${s.stages[st.id]?.summary ?? ""}`,
      s.questions.length ? `Open questions:\n${s.questions.map((q) => `  - ${q}`).join("\n")}` : "No open questions.",
      s.criteria.length ? `Acceptance criteria: ${s.criteria.map((c) => c.id).join(", ")}` : "",
    ].filter(Boolean).join("\n");
    const evidence = [gate === "spec" ? a.spec : gate === "design" ? a.design : gate === "release" ? a.releaseNotes : "traceability.csv", `.agenticrig/runs/${s.issueKey}/audit.jsonl`];
    const questions = this.gateQuestions(s);
    const decision = await this.d.gate.request({ issueKey: s.issueKey, gate, tier: s.tier, summary, evidence, ...(this.d.dryRun ? { dryRun: true } : {}), ...(questions.length ? { questions } : {}) });
    this.audit.write({ type: "gate", runId: s.runId, gate, status: decision.status, by: decision.by, comment: decision.comment });
    const selfApproval = decision.status === "approved" && s.tier === "high" && decision.by === s.requestedBy && decision.by !== "auto-approve (dry run)";
    const answered = decision.status === "pending" || selfApproval ? [] : this.takeAnswers(s, gate, decision);
    if (answered === null) return false; // refused by the input guardrail; the gate asks again

    if (decision.status === "approved") {
      if (s.tier === "high" && decision.by && decision.by === s.requestedBy && decision.by !== "auto-approve (dry run)") {
        this.audit.write({ type: "gate.sod-blocked", runId: s.runId, gate, by: decision.by, requestedBy: s.requestedBy });
        this.d.gate.reset?.(gate);
        s.gates[gate] = { status: "pending" };
        s.status = "waiting-gate";
        s.reason = `Separation of duties: ${decision.by} started this high-risk run and cannot approve gate "${gate}". Another person must approve with: agenticrig approve ${s.issueKey} ${gate} --by <other-name>`;
        this.d.log(`  BLOCKED: ${s.reason}`);
        return false;
      }
      s.gates[gate] = { status: "approved", by: decision.by, at: decision.at };
      this.d.log(`  gate ${gate}: approved by ${decision.by}`);
      await this.comment(s.issueKey, [`Gate "${gate}" approved by ${decision.by}.`, ...answersComment(answered)].join("\n"));
      // The page's status line follows the decision.
      if (gate === "spec") await this.publishStory(s, item);
      if (gate === "design") await this.publishDesign(s);
      if (gate === "release") await this.publishDeliveryReport(s, item);
      return true;
    }
    if (decision.status === "rejected") {
      s.gates[gate] = { status: "rejected", by: decision.by, at: decision.at, comment: decision.comment };
      const feedback = [decision.comment ?? "", answersFeedback(answered)].filter(Boolean).join("\n\n");
      s.stages[st.id] = { ...(s.stages[st.id] ?? { attempts: 0, costUsd: 0 }), status: "pending", feedback };
      this.d.gate.reset?.(gate);
      s.status = "changes-requested";
      s.reason = `Gate "${gate}" rejected by ${decision.by}: ${decision.comment ?? ""}`;
      this.d.log(`  gate ${gate}: changes requested. Run again to rework the ${st.id} stage.`);
      await this.comment(s.issueKey, [s.reason, ...answersComment(answered)].join("\n"));
      return false;
    }
    s.gates[gate] = { status: "pending" };
    s.status = "waiting-gate";
    s.reason = `${this.d.dryRun ? "Dry run (placeholder content): " : ""}Waiting for gate "${gate}". Approve with: agenticrig approve ${s.issueKey} ${gate} --by <name>`;
    this.d.log(`  ${s.reason}`);
    await this.comment(s.issueKey, `Waiting for human approval at gate "${gate}" (risk ${s.tier}).\n${summary}`);
    return false;
  }

  /** Open questions from intake and design that nobody has answered yet. */
  private gateQuestions(s: RunState, onlyOpen = true): GateQuestion[] {
    return openQuestions(s.questions.map((q) => (q.startsWith("Design: ") ? { text: q.slice(8), source: "design" } : { text: q, source: "intake" })), onlyOpen ? s.answers : []);
  }

  /**
   * Record the answers given with a gate decision: screened like any people-written input, kept on the
   * run, and shown to every later stage. Returns null when the input guardrail refuses them.
   */
  private takeAnswers(s: RunState, gate: GateId, decision: { by?: string; at?: string; answers?: { id: string; answer: string }[] }): GateAnswer[] | null {
    // Match against every question raised, answered or not: `approve` may already have recorded these.
    const given = recordAnswers(this.gateQuestions(s, false), decision.answers, gate, decision.by ?? "", decision.at ?? new Date().toISOString());
    const fresh = given.filter((a) => !s.answers?.some((x) => x.id === a.id && x.answer === a.answer && x.gate === a.gate));
    if (!fresh.length) return given;
    const g = this.cfg.guardrails;
    const scr = screenAnswers(fresh, s.issueKey, [SECRET_SENSOR, ...this.lc.packs.flatMap((p) => p.patternSensors)], g.inputScreening);
    if (scr.signals.length) {
      this.audit.write({ type: "input.injection-signals", runId: s.runId, signals: scr.signals });
      const reason = `input contains instruction-like text (${describeSignals(scr.signals)}); every gate applies`;
      if (g.raiseRiskOnInjectionSignals && !s.tierReasons.includes(reason)) { s.tier = "high"; s.tierReasons.push(reason); this.d.log(`  WARNING: ${reason}`); }
    }
    if (scr.warning) this.d.log(`  WARNING: possible sensitive data in the answers (${scr.warning}).`);
    if (scr.blocked) {
      this.audit.write({ type: "gate.answers-refused", runId: s.runId, gate, by: decision.by, hits: scr.blocked });
      this.d.gate.reset?.(gate);
      s.gates[gate] = { status: "pending" };
      s.status = "waiting-gate";
      s.reason = `The answers at gate "${gate}" may contain sensitive data (${scr.blocked}). Nothing was recorded and no model has seen them. Decide again with synthetic values: agenticrig approve ${s.issueKey} ${gate} --by <name>`;
      this.d.log(`  BLOCKED: ${s.reason}`);
      return null;
    }
    s.answers = mergeAnswers(s.answers, fresh);
    this.audit.write({ type: "gate.answers", runId: s.runId, gate, by: decision.by, answered: fresh.map((a) => ({ id: a.id, chars: a.answer.length })) });
    this.d.log(`  gate ${gate}: ${fresh.length} open question(s) answered by ${decision.by}; later stages use the answers`);
    return given;
  }

  private async escalate(s: RunState, stage: StageId): Promise<RunState> {
    const st = s.stages[stage];
    const why = st?.sensors?.filter((r) => !r.ok).map((r) => `${r.name}: ${r.details.split("\n")[0]}`).join("; ") ?? "agent did not finish";
    s.status = "escalated";
    s.reason = `Stage "${stage}" did not pass after ${st?.attempts} attempt(s): ${why}`;
    this.d.log(`ESCALATED: ${s.reason}`);
    this.audit.write({ type: "run.escalated", runId: s.runId, stage, reason: s.reason });
    await this.comment(s.issueKey, `Escalated to a human. ${s.reason}`);
    await this.transition(s.issueKey, this.cfg.jira.transitions.escalated);
    return this.finish(s);
  }

  private async stop(s: RunState, status: "killed" | "budget-stopped", reason: string): Promise<RunState> {
    s.status = status;
    s.reason = reason;
    this.d.log(`STOPPED: ${reason}`);
    this.audit.write({ type: `run.${status}`, runId: s.runId, reason });
    await this.comment(s.issueKey, `Run stopped: ${reason}`);
    return this.finish(s);
  }

  private finish(s: RunState): RunState {
    saveState(this.d.repo, s);
    this.remember(s);
    return s;
  }
}

#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig, loadSinglePack } from "./config/load.js";
import { GateId, type StageId } from "./config/schema.js";
import { DryRunRunner } from "./agents/dryRun.js";
import { SdkAgentRunner } from "./agents/runner.js";
import { AuditLog } from "./evidence/audit.js";
import { AutoApproveGate, FileGate, InteractiveGate, type GateService } from "./gates/gates.js";
import { GitHubRepo, pullRequestTarget } from "./integrations/github/client.js";
import { JiraClient } from "./integrations/jira/client.js";
import { Orchestrator } from "./orchestrator/orchestrator.js";
import { ensureHarnessDir, harnessDir, killInfo, killed, loadState, runDir } from "./orchestrator/state.js";
import { currentUser } from "./util/exec.js";
import { doctor } from "./doctor.js";
import { ConfluenceClient } from "./integrations/confluence/client.js";
import { DryRunPlanRunner } from "./planning/dryRun.js";
import { Planner } from "./planning/planner.js";
import { PLAN_GATES, loadPlan, planDir, type PlanGateId } from "./planning/state.js";
import { SECRET_SENSOR } from "./sensors/patterns.js";
import { explainStage, memoryShow, verifyMemory } from "./memory/admin.js";
import { decideLesson, expireDue, getLesson, LessonError, loadLessons, purgeLesson } from "./memory/lessons.js";
import { promoteLesson, reflect } from "./memory/reflect.js";
import type { Config } from "./config/schema.js";
import type { SdkRunnerOptions } from "./agents/runner.js";
import { resetSandbox } from "./guards/sandbox.js";
import { ModeMismatchError, recordedMode } from "./orchestrator/mode.js";
import { parseAnswerArgs, recordAnswers, screenAnswers } from "./gates/answers.js";
import { exportPage, issueRows, startConsole } from "./ui/server.js";
import { listRecordings } from "./ui/recordings.js";

/** Sandbox and environment allow-list for live agent sessions, from guardrails in the config. */
const runnerOptions = (c: Config): SdkRunnerOptions => ({ sandbox: c.guardrails.sandbox, envAllow: c.guardrails.agentEnvAllow });
import { memoryAudit, memoryDir, memoryIsOff, memoryOffFile, MemoryStore } from "./memory/store.js";

const HELP = `AgenticRig: agents bring the power. The rig decides where it goes.

Usage:
  agenticrig plan <EPIC-KEY> [--brief <file>] [--repo <path>] [--interactive] [--dry-run [--yes]] [--start-over]
                                   requirements -> enhanced epic -> user stories -> Jira, with gates
  agenticrig publish <ISSUE-KEY> [--repo <path>]   bring the run's Confluence pages up to date (story, discovery, design, ADRs, delivery report)
  agenticrig report <ISSUE-KEY> [--repo <path>]    write the delivery report (DORA metrics, time, cost) now; also published at release approval
  agenticrig run <ISSUE-KEY> [--repo <path>] [--config <file>] [--interactive] [--dry-run [--yes]] [--start-over] [--refresh-memory --reason "..."]
                                   a plan or run keeps the mode it started in (dry run or live); --start-over keeps the old one, renamed, and starts again
  agenticrig approve <ISSUE-KEY> <gate> --by <name> [--reject --comment "..."] [--repo <path>]
  agenticrig rework <ISSUE-KEY> --from <stage> --by <name> --reason "..." [--repo <path>]
                                   send a run back to a stage after its gates were approved; later stages run again
  agenticrig status <ISSUE-KEY> [--repo <path>]
  agenticrig kill [<ISSUE-KEY>] [--repo <path>]     stop a plan or run now: aborts its agent within seconds; no gate, publish, commit or push until cleared
  agenticrig unkill [<ISSUE-KEY>] --by <name> [--reason "..."]   clear the kill switch (recorded in the audit log)
  agenticrig verify-audit <ISSUE-KEY> [--memory] [--repo <path>]   --memory also checks agent memory
  agenticrig explain <ISSUE-KEY> --stage <stage> [--repo <path>]  rebuild the memory a stage was shown, with its source runs

Agent memory (off until memory.enabled: true):
  agenticrig memory show|verify [--repo <path>]
  agenticrig memory off|on [--by <name>]           stop or resume showing memory to agents (recording continues)
  agenticrig memory purge --signature <sig> | --run <run-id> | --lesson <ID>  --by <name> --reason "..."
  agenticrig reflect [--repo <path>]               propose lessons from failures that keep repeating
  agenticrig lessons list [--repo <path>]
  agenticrig lessons show|approve|reject|retire|renew <ID> --by <name> [--comment "..."]
  agenticrig doctor [--repo <path>] [--config <file>]
  agenticrig ui [--repo <path>] [--port 4317]     web console: pick an epic or story, run it, approve gates, replay recorded runs
  agenticrig ui --export <file.html> [--repo <path>]   write a standalone replay page of the repo's recorded runs
  agenticrig pack <pack-name> <command> [args...]  run a CLI command contributed by a vertical pack (e.g. pack hls validate-fhir)

Gates: delivery ${GateId.options.filter((g) => !(PLAN_GATES as string[]).includes(g)).join(", ")}; planning ${PLAN_GATES.join(", ")}
Environment: see .env.example (ANTHROPIC_API_KEY or a cloud provider, JIRA_*, GITHUB_TOKEN).`;

/**
 * Load the harness .env. Accepts `export NAME=value`, quotes and trailing comments. A variable already
 * set in the shell wins, unless it is empty (an empty shell variable would otherwise hide the .env value).
 * Where each value came from is recorded (never the value) so doctor can explain credential problems.
 */
function loadDotEnv(root: string): void {
  const p = join(root, ".env");
  if (!existsSync(p)) return;
  const sources: Record<string, string> = {};
  for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (/^".*"$|^'.*'$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    if (!v) continue;
    const shell = process.env[m[1]];
    if (shell === undefined || shell === "") { process.env[m[1]] = v; sources[m[1]] = ".env"; }
    else sources[m[1]] = shell === v ? "shell (same as .env)" : "shell (overrides a different value in .env)";
  }
  process.env.AGENTICRIG_ENV_SOURCES = JSON.stringify(sources);
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: "string" }, config: { type: "string" }, by: { type: "string" }, comment: { type: "string" }, from: { type: "string" }, reason: { type: "string" },
      reject: { type: "boolean" }, brief: { type: "string" }, "dry-run": { type: "boolean" }, yes: { type: "boolean" }, interactive: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      server: { type: "string" }, jar: { type: "string" }, profile: { type: "string" }, ig: { type: "string", multiple: true }, json: { type: "boolean" },
      memory: { type: "boolean" }, stage: { type: "string" }, port: { type: "string" }, export: { type: "string" }, "start-over": { type: "boolean" }, answer: { type: "string", multiple: true }, signature: { type: "string" }, run: { type: "string" }, lesson: { type: "string" }, "refresh-memory": { type: "boolean" },
    },
  });
  const [cmd, key, gateArg] = positionals;
  if (!cmd || values.help) { console.log(HELP); return 0; }

  const harnessRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  loadDotEnv(harnessRoot);
  const repo = resolve(values.repo ?? process.cwd());
  const configPath = values.config ?? (existsSync(join(repo, "agenticrig.config.yaml")) ? join(repo, "agenticrig.config.yaml") : join(harnessRoot, "agenticrig.config.yaml"));

  if (cmd === "doctor") return doctor(configPath, repo);
  if (cmd === "pack") {
    const packName = positionals[1];
    const subCmd = positionals[2];
    if (!packName) { console.error("Usage: agenticrig pack <pack-name> <command> [args...]"); return 2; }
    const { manifest, plugin } = await loadSinglePack(dirname(configPath), packName);
    const cmds = plugin?.commands ?? [];
    if (!subCmd) {
      console.log(`Pack "${manifest.name}": ${manifest.description || "no description"}`);
      if (!cmds.length) { console.log("No CLI commands registered by this pack."); return 0; }
      console.log("\nCommands:");
      for (const c of cmds) console.log(`  ${c.name.padEnd(18)} ${c.summary}\n    ${c.usage}`);
      return 0;
    }
    const found = cmds.find((c) => c.name === subCmd);
    if (!found) {
      console.error(`Pack "${manifest.name}" has no command "${subCmd}". Available: ${cmds.map((c) => c.name).join(", ") || "none"}.`);
      return 2;
    }
    return found.run(positionals.slice(3), values);
  }
  if (cmd === "kill" || cmd === "unkill") {
    ensureHarnessDir(repo);
    const target = key ? join(runDir(repo, key), "KILL") : join(harnessDir(repo), "KILL");
    // Record it in the plan's and run's own audit logs (only those that exist).
    const record = (event: { type: string } & Record<string, unknown>) => {
      if (!key) return;
      const p = loadPlan(repo, key), r = loadState(repo, key);
      if (p) new AuditLog(join(planDir(repo, key), "audit.jsonl")).write({ ...event, runId: p.planId });
      if (r) new AuditLog(join(runDir(repo, key), "audit.jsonl")).write({ ...event, runId: r.runId });
    };
    if (cmd === "kill") {
      if (key) mkdirSync(runDir(repo, key), { recursive: true });
      const by = values.by?.trim() || currentUser(repo);
      writeFileSync(target, `killed by ${by} at ${new Date().toISOString()}\n`);
      record({ type: "kill.set", by, scope: key ?? "repo" });
      console.log(`Kill switch set: ${target}. A running agent stops within seconds; no gate, publish, commit or push happens until it is cleared with: agenticrig unkill${key ? ` ${key}` : ""} --by <name>`);
      return 0;
    }
    if (!values.by?.trim()) { console.error("--by <name> is required: clearing the kill switch is recorded with a person's identity."); return 2; }
    if (!existsSync(target)) {
      console.log(`No kill switch at ${target}.${key && killed(repo, key) ? ` The repository-wide one is set (${killInfo(repo, key)}): clear it with agenticrig unkill --by <name>.` : ""}`);
      return 0;
    }
    const was = readFileSync(target, "utf8").trim();
    unlinkSync(target);
    record({ type: "kill.cleared", by: values.by.trim(), reason: values.reason?.trim() || undefined, was });
    console.log(`Kill switch cleared by ${values.by.trim()} (${was}).${key ? ` Continue with: agenticrig ${loadPlan(repo, key) ? "plan" : "run"} ${key}` : ""}`);
    return 0;
  }
  if (cmd === "ui") {
    const lc = await loadConfig(configPath);
    const jira = process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN ? JiraClient.fromEnv(lc.config.jira.baseUrl) : undefined;
    if (values.export) {
      const recordings = listRecordings(repo);
      const issues = await issueRows({ repo, lc, jira }, recordings);
      const out = resolve(values.export);
      writeFileSync(out, exportPage({ project: lc.config.jira.projectKey, issues, recordings }));
      console.log(`Wrote ${out}: ${issues.length} work item(s), ${recordings.length} recording(s). It replays only; run agenticrig ui for live runs.`);
      return 0;
    }
    const port = values.port ? Number(values.port) : 4317;
    if (!Number.isInteger(port) || port < 0 || port > 65535) { console.error("--port must be a number from 0 to 65535."); return 2; }
    const c = await startConsole({ repo, harnessRoot, lc, port, jira, log: (m) => console.log(m) });
    console.log(`AgenticRig web console: ${c.url}\nRepository: ${repo}\nJira: ${jira ? "connected" : "no credentials (using .agenticrig/issues and recordings)"}\nListening on loopback only. Press Ctrl-C to stop.`);
    await new Promise<void>((res) => { const stop = () => { void c.close().then(res); }; process.once("SIGINT", stop); process.once("SIGTERM", stop); });
    return 0;
  }
  if (values.by) values.by = values.by.replace(/[\u201C\u201D\u2018\u2019"'`]/g, "").trim();
  if (cmd === "memory" || cmd === "lessons" || cmd === "reflect") return memoryCommand(cmd, key, gateArg, values, repo, configPath);
  if (!key) { console.error("Missing <ISSUE-KEY>.\n\n" + HELP); return 2; }
  if (cmd === "explain") {
    if (!values.stage) { console.error("Usage: agenticrig explain <ISSUE-KEY> --stage <stage>"); return 2; }
    const lc = await loadConfig(configPath);
    console.log(explainStage(repo, key, values.stage, lc.config.memory, [SECRET_SENSOR, ...lc.packs.flatMap((p) => p.patternSensors)]));
    return 0;
  }
  if (cmd === "status") {
    const p = loadPlan(repo, key);
    if (p) {
      console.log(`${p.planId} | plan ${p.status}${p.reason ? ` | ${p.reason}` : ""}\ntier ${p.tier} | cost $${p.costUsd.toFixed(2)}`);
      for (const [id, st] of Object.entries(p.stages)) console.log(`  ${id.padEnd(12)} ${st!.status.padEnd(8)} attempts ${st!.attempts} $${st!.costUsd.toFixed(2)}`);
      for (const [g, st] of Object.entries(p.gates)) console.log(`  gate ${g.padEnd(12)} ${st!.status}${st!.by ? ` by ${st!.by}` : ""}`);
      for (const [sid, k] of Object.entries(p.published.stories)) console.log(`  ${sid} -> ${k}`);
    }
    const s = loadState(repo, key);
    if (!s) { if (!p) console.log(`No plan or run for ${key} in ${repo}.`); return p ? 0 : 1; }
    console.log(`${s.runId} | ${s.status}${s.reason ? ` | ${s.reason}` : ""}\ntier ${s.tier} (${s.tierReasons.join("; ")}) | branch ${s.branch} | cost $${s.costUsd.toFixed(2)}`);
    for (const [id, st] of Object.entries(s.stages)) console.log(`  ${id.padEnd(10)} ${st!.status.padEnd(8)} attempts ${st!.attempts} $${st!.costUsd.toFixed(2)}${st!.denials?.length ? ` guard-blocks ${st!.denials.length}` : ""}`);
    for (const [g, st] of Object.entries(s.gates)) console.log(`  gate ${g.padEnd(8)} ${st!.status}${st!.by ? ` by ${st!.by}` : ""}`);
    if (s.pullRequestUrl) console.log(`  PR: ${s.pullRequestUrl}`);
    return 0;
  }
  if (cmd === "verify-audit") {
    const planLog = join(planDir(repo, key), "audit.jsonl");
    const r = AuditLog.verify(existsSync(join(runDir(repo, key), "audit.jsonl")) || !existsSync(planLog) ? join(runDir(repo, key), "audit.jsonl") : planLog);
    console.log(r.ok ? `Audit chain intact (${r.records} records).` : `Audit chain BROKEN at record ${r.brokenAt}.`);
    if (!values.memory) return r.ok ? 0 : 1;
    const lc = await loadConfig(configPath);
    const v = verifyMemory(repo, [SECRET_SENSOR, ...lc.packs.flatMap((p) => p.patternSensors)]);
    for (const l of v.lines) console.log(l);
    return r.ok && v.ok ? 0 : 1;
  }
  if (cmd === "approve") {
    const gate = GateId.parse(gateArg);
    if (!values.by) { console.error("--by <name> is required: approvals carry a person's identity."); return 2; }
    if (killed(repo, key)) {
      console.error(`Not recorded: the kill switch is set for ${key} (${killInfo(repo, key)}). No gate can be decided until it is cleared: agenticrig unkill ${key} --by <name>`);
      return 3;
    }
    const isPlan = (PLAN_GATES as string[]).includes(gate);
    const s = isPlan ? loadPlan(repo, key) : loadState(repo, key);
    if (s?.tier === "high" && s.requestedBy === values.by) {
      console.error(`Separation of duties: ${values.by} started this high-risk run and cannot approve its gates.`);
      return 3;
    }
    const evidenceDir = isPlan ? planDir(repo, key) : runDir(repo, key);
    const dry = recordedMode(s, join(evidenceDir, "audit.jsonl")) === "dry-run";
    // Answers to the gate's open questions: --answer <id>=<text>, ids from the gate request.
    let answers: { id: string; answer: string }[] = [];
    if (values.answer?.length) {
      try { answers = parseAnswerArgs(values.answer); } catch (e) { console.error(e instanceof Error ? e.message : String(e)); return 2; }
      const asked = FileGate.pendingRequest(evidenceDir, gate)?.questions ?? [];
      const unknown = answers.filter((a) => !asked.some((q) => q.id === a.id)).map((a) => a.id);
      if (unknown.length) {
        console.error(`No open question ${unknown.join(", ")} at gate ${gate}.${asked.length ? ` Open questions:\n${asked.map((q) => `  ${q.id} ${q.text}`).join("\n")}` : " This gate has no open questions."}`);
        return 2;
      }
      const lcA = await loadConfig(configPath);
      const scr = screenAnswers(recordAnswers(asked, answers, gate, values.by, new Date().toISOString()), key, [SECRET_SENSOR, ...lcA.packs.flatMap((p) => p.patternSensors)], lcA.config.guardrails.inputScreening);
      if (scr.blocked) { console.error(`Not recorded: the answers may contain sensitive data (${scr.blocked}). Use synthetic values.`); return 3; }
    }
    FileGate.decide(evidenceDir, gate, { status: values.reject ? "rejected" : "approved", by: values.by, comment: values.comment, ...(answers.length ? { answers } : {}) });
    if (answers.length) console.log(`${answers.length} open question(s) answered. ${values.reject ? "The stage reworks its output to agree with them." : "Later stages, the documents and Jira use the answers."}`);
    if (dry) console.log(`Note: ${key} is a dry run. This decision is on the offline agent's placeholder content, not real output; it is not recorded in Jira or Confluence, and a live run will not build on it.`);
    if (!isPlan && s && !dry) {
      // Show the decision in Jira and Confluence now, not only when the run is next started.
      try {
        const lc = await loadConfig(configPath);
        const jira = process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN ? JiraClient.fromEnv(lc.config.jira.baseUrl) : undefined;
        const confluence = jira && lc.config.confluence?.enabled ? ConfluenceClient.fromEnv(lc.config.confluence.baseUrl ?? lc.config.jira.baseUrl) : undefined;
        const orch = new Orchestrator(lc, { runner: new DryRunRunner(key), gate: new FileGate(runDir(repo, key)), jira, confluence, repo, dryRun: !jira, log: (m) => console.log(m) });
        await orch.recordDecision(key, gate, { status: values.reject ? "rejected" : "approved", by: values.by, at: new Date().toISOString(), comment: values.comment, ...(answers.length ? { answers } : {}) });
        if (jira) console.log(`Recorded on ${key} in Jira${confluence ? " and Confluence" : ""}.`);
      } catch (e) {
        console.log(`Decision saved; Jira and Confluence will show it when the run continues (${e instanceof Error ? e.message : e}).`);
      }
    }
    console.log(`Gate ${gate} ${values.reject ? "rejected" : "approved"} by ${values.by}. Nothing runs until you continue with: agenticrig ${isPlan ? "plan" : "run"} ${key}${repo !== process.cwd() ? ` --repo ${values.repo ?? repo}` : ""}`);
    return 0;
  }
  if (cmd === "rework") {
    if (!key || !values.from || !values.by || !values.reason?.trim()) {
      console.error('Usage: agenticrig rework <ISSUE-KEY> --from <stage> --by <name> --reason "why"   (every option is required)');
      return 2;
    }
    const lc = await loadConfig(configPath);
    const jira = process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN ? JiraClient.fromEnv(lc.config.jira.baseUrl) : undefined;
    const orch = new Orchestrator(lc, { runner: new DryRunRunner(key), gate: new FileGate(runDir(repo, key)), jira, repo, dryRun: !jira, log: (m) => console.log(m) });
    try {
      const s = await orch.rework(key, values.from as StageId, values.by, values.reason.trim());
      const again = lc.config.stages.filter((x) => ["pending", "stale"].includes(s.stages[x.id]?.status ?? "pending")).map((x) => x.id);
      console.log(`${key} goes back to ${values.from}. Runs again: ${again.join(", ")}.${jira ? ` Recorded on ${key} in Jira.` : ""}`);
      console.log(`Nothing runs until you continue with: agenticrig run ${key}${repo !== process.cwd() ? ` --repo ${values.repo ?? repo}` : ""}`);
      return 0;
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      return 1;
    }
  }
  if (cmd === "report") {
    const lc = await loadConfig(configPath);
    const jira = process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN ? JiraClient.fromEnv(lc.config.jira.baseUrl) : undefined;
    const confluence = jira && lc.config.confluence?.enabled ? ConfluenceClient.fromEnv(lc.config.confluence.baseUrl ?? lc.config.jira.baseUrl) : undefined;
    const orch = new Orchestrator(lc, { runner: new DryRunRunner(key), gate: new FileGate(runDir(repo, key)), jira, confluence, repo, dryRun: !jira, log: (m) => console.log(m) });
    const r = await orch.deliveryReport(key);
    if (!r) { console.error(`No run for ${key} in ${repo}.`); return 1; }
    console.log(`Delivery report: ${r.markdownPath}${r.state.deliveryReport?.page ? `\nConfluence: ${r.state.deliveryReport.page.url}` : ""}`);
    return 0;
  }
  if (cmd === "publish") {
    const lc = await loadConfig(configPath);
    if (!lc.config.confluence?.enabled) { console.error("Confluence is not enabled in the config (confluence.enabled)."); return 2; }
    const jira = JiraClient.fromEnv(lc.config.jira.baseUrl);
    const confluence = ConfluenceClient.fromEnv(lc.config.confluence.baseUrl ?? lc.config.jira.baseUrl);
    const orch = new Orchestrator(lc, { runner: new DryRunRunner(key), gate: new FileGate(runDir(repo, key)), jira, confluence, repo, dryRun: false, log: (m) => console.log(m) });
    const s = await orch.publishAll(key);
    if (!s) { console.error(`No run for ${key} in ${repo}.`); return 1; }
    console.log(`Confluence is in step with run ${s.runId}.`);
    return 0;
  }
  if (cmd === "plan") {
    const dryRun = !!values["dry-run"];
    if (values.yes && !dryRun) { console.error("--yes auto-approves gates and is only allowed with --dry-run."); return 2; }
    const lc = await loadConfig(configPath);
    const jira = dryRun ? undefined : JiraClient.fromEnv(lc.config.jira.baseUrl);
    const gate: GateService = values.yes ? new AutoApproveGate() : values.interactive ? new InteractiveGate(currentUser(repo)) : new FileGate(planDir(repo, key));
    const confluence = !dryRun && lc.config.confluence?.enabled ? ConfluenceClient.fromEnv(lc.config.confluence.baseUrl ?? lc.config.jira.baseUrl) : undefined;
    if (values["refresh-memory"] && !values.reason?.trim()) { console.error('--refresh-memory needs --reason "why": the new snapshot is recorded with it.'); return 2; }
    const planner = new Planner(lc, { runner: dryRun ? new DryRunPlanRunner() : new SdkAgentRunner(runnerOptions(lc.config)), gate, jira, confluence, repo, dryRun, brief: values.brief, log: (m) => console.log(m), refreshMemory: values["refresh-memory"] ? values.reason!.trim() : undefined, startOver: !!values["start-over"], repoFlag: values.repo ? ` --repo ${values.repo}` : "" });
    let p;
    try { p = await planner.plan(key); } catch (e) { if (e instanceof ModeMismatchError) { console.error(e.message); return 3; } throw e; }
    console.log(`\nResult: ${p.status}${p.reason && p.status !== "previewed" ? ` (${p.reason})` : ""}. Evidence: ${planDir(repo, key)}`);
    return ["published", "previewed", "waiting-gate"].includes(p.status) ? 0 : 1;
  }
  if (cmd === "run") {
    const dryRun = !!values["dry-run"];
    if (values.yes && !dryRun) { console.error("--yes auto-approves gates and is only allowed with --dry-run."); return 2; }
    const lc = await loadConfig(configPath);
    const cfg = lc.config;
    const jira = dryRun ? undefined : JiraClient.fromEnv(cfg.jira.baseUrl);
    const target = pullRequestTarget(repo, cfg.github);
    for (const w of target.warnings) console.log(`Note: ${w}`);
    const [owner, name] = [target.owner, target.repo];
    const github = dryRun ? undefined : new GitHubRepo(owner, name, process.env.GITHUB_TOKEN, fetch, { apiBaseUrl: cfg.github.apiBaseUrl, webBaseUrl: cfg.github.webBaseUrl });
    const gate: GateService = values.yes ? new AutoApproveGate() : values.interactive ? new InteractiveGate(currentUser(repo)) : new FileGate(runDir(repo, key));
    if (values["refresh-memory"] && !values.reason?.trim()) { console.error('--refresh-memory needs --reason "why": the new snapshot is recorded with it.'); return 2; }
    const orch = new Orchestrator(lc, {
      runner: dryRun ? new DryRunRunner(key) : new SdkAgentRunner(runnerOptions(lc.config)),
      gate, jira, github, repo, dryRun, log: (m) => console.log(m), refreshMemory: values["refresh-memory"] ? values.reason!.trim() : undefined,
      startOver: !!values["start-over"], repoFlag: values.repo ? ` --repo ${values.repo}` : "",
      confluence: !dryRun && cfg.confluence?.enabled ? ConfluenceClient.fromEnv(cfg.confluence.baseUrl ?? cfg.jira.baseUrl) : undefined,
    });
    let s;
    try { s = await orch.run(key); } catch (e) { if (e instanceof ModeMismatchError) { console.error(e.message); return 3; } throw e; } finally { await resetSandbox(); }
    console.log(`\nResult: ${s.status}${s.reason ? ` (${s.reason})` : ""}. Evidence: ${runDir(repo, key)}`);
    return s.status === "done" || s.status === "waiting-gate" ? 0 : 1;
  }
  console.error(`Unknown command "${cmd}".\n\n${HELP}`);
  return 2;
}

type Values = Record<string, string | boolean | string[] | undefined>;

/** agenticrig memory | lessons | reflect: operate agent memory for the repository. */
async function memoryCommand(cmd: string, sub: string | undefined, id: string | undefined, v: Values, repo: string, configPath: string): Promise<number> {
  const lc = await loadConfig(configPath);
  const cfg = lc.config.memory;
  const sensors = [SECRET_SENSOR, ...lc.packs.flatMap((p) => p.patternSensors)];
  const by = typeof v.by === "string" ? v.by : "";
  const comment = typeof v.comment === "string" ? v.comment : undefined;
  const needBy = () => { if (!by) { console.error("--by <name> is required: memory decisions carry a person's identity."); return false; } return true; };

  if (cmd === "reflect") {
    const dryRun = !!v["dry-run"];
    const jira = !dryRun && process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN ? JiraClient.fromEnv(lc.config.jira.baseUrl) : undefined;
    const r = await reflect({ lc, repo, runner: dryRun ? new DryRunRunner("reflection") : new SdkAgentRunner(runnerOptions(lc.config)), jira, sensors, dryRun, log: (m) => console.log(m) });
    console.log(`Reflection: ${r.candidates.length} candidate(s), ${r.proposed.length} lesson(s) proposed, ${r.rejected.length} draft(s) rejected, $${r.costUsd.toFixed(2)}.`);
    for (const x of r.rejected) console.log(`  rejected ${x.signature}: ${x.reason}`);
    for (const x of r.noLesson) console.log(`  no lesson for ${x.signature}: ${x.reason}`);
    return 0;
  }

  if (cmd === "memory") {
    if (sub === "show" || !sub) { console.log(memoryShow(repo, cfg)); return 0; }
    if (sub === "verify") {
      const r = verifyMemory(repo, sensors);
      for (const l of r.lines) console.log(l);
      return r.ok ? 0 : 1;
    }
    if (sub === "off") {
      mkdirSync(memoryDir(repo), { recursive: true });
      writeFileSync(memoryOffFile(repo), `memory switched off by ${by || currentUser(repo)} at ${new Date().toISOString()}\n`);
      memoryAudit(repo).write({ type: "memory.off", runId: "memory", by: by || currentUser(repo) });
      console.log("Memory switched off: no pitfalls, lessons or memory search are shown to agents from the next stage on. Recording continues. Resume with: agenticrig memory on");
      return 0;
    }
    if (sub === "on") {
      if (memoryIsOff(repo)) { unlinkSync(memoryOffFile(repo)); memoryAudit(repo).write({ type: "memory.on", runId: "memory", by: by || currentUser(repo) }); }
      console.log(cfg.enabled ? "Memory is on." : "The switch is on, but memory.enabled is false in the config, so nothing is shown yet.");
      return 0;
    }
    if (sub === "purge") {
      const reason = typeof v.reason === "string" ? v.reason.trim() : "";
      if (!needBy() || !reason) { console.error('Usage: agenticrig memory purge --signature <sig> | --run <run-id> | --lesson <ID> --by <name> --reason "why"'); return 2; }
      if (typeof v.lesson === "string") {
        try { const t = purgeLesson(repo, v.lesson, by, reason); console.log(`${t.id} purged; a tombstone keeps its id and previous hash.`); return 0; } catch (e) { console.error(e instanceof Error ? e.message : e); return 1; }
      }
      const match = { signature: typeof v.signature === "string" ? v.signature : undefined, runId: typeof v.run === "string" ? v.run : undefined };
      if (!match.signature && !match.runId) { console.error("Name what to purge: --signature, --run or --lesson."); return 2; }
      const r = new MemoryStore(repo).purge(match, by, reason);
      memoryAudit(repo).write({ type: "memory.purge", runId: "memory", by, reason, signature: match.signature, purgedRun: match.runId, removed: r.removed, segments: r.segments });
      console.log(`${r.removed} episode(s) removed; ${r.segments.length} segment(s) re-chained with tombstones. Old and new segment hashes are in the memory audit log.`);
      return 0;
    }
    console.error(`Unknown memory command "${sub}". Use show, verify, off, on or purge.`);
    return 2;
  }

  // lessons
  if (sub === "list" || !sub) {
    const expired = expireDue(repo);
    if (expired.length) console.log(`Expired (not renewed in time): ${expired.join(", ")}`);
    const { lessons, problems } = loadLessons(repo);
    if (!lessons.length) console.log("No lessons yet. They are proposed by: agenticrig reflect");
    for (const { lesson: l, trusted } of lessons) {
      console.log(`${l.id}  ${l.state.padEnd(10)} ${l.target.padEnd(11)} v${l.version}  ${l.scope.stages.join(",")}  ${l.statement}${trusted ? "" : "  [NOT TRUSTED: edited outside the CLI]"}`);
      if (l.state === "proposed" && l.approvals.length) console.log(`        approvals so far: ${l.approvals.map((a) => a.by).join(", ")}`);
      if (l.state === "active") console.log(`        expires ${l.expiresAt?.slice(0, 10)}${l.pr ? `, pull request ${l.pr}` : ""}`);
    }
    for (const p of problems) console.log(`warn  ${p}`);
    return 0;
  }
  if (!id) { console.error(`Usage: agenticrig lessons ${sub} <ID>${sub === "show" ? "" : " --by <name>"}`); return 2; }
  if (sub === "show") {
    const x = getLesson(repo, id);
    if (!x) { console.error(`No lesson ${id}.`); return 1; }
    const eps = new Map(new MemoryStore(repo).allEpisodes().map((e) => [e.id, e]));
    console.log(JSON.stringify({ ...x.lesson, trusted: x.trusted, problem: x.problem }, null, 2));
    console.log("Evidence:");
    for (const e of x.lesson.evidence) { const ep = eps.get(e); console.log(`  ${e}: ${ep ? `${ep.issueKey} ${ep.runId} ${ep.stage} attempt ${ep.attempt ?? "-"}: ${ep.detail}` : "(expired or purged)"}`); }
    return 0;
  }
  if (!["approve", "reject", "retire", "renew"].includes(sub)) { console.error(`Unknown lessons command "${sub}". Use list, show, approve, reject, retire or renew.`); return 2; }
  if (!needBy()) return 2;
  try {
    const l = decideLesson(repo, id, sub as "approve" | "reject" | "retire" | "renew", by, cfg.lessons, comment);
    if (sub === "approve" && l.state === "proposed") { console.log(`${id}: approval recorded (${l.approvals.length} of 2). A second, different person must approve it before it is shown to agents.`); return 0; }
    console.log(`${id} is ${l.state} (version ${l.version}).${l.state === "active" ? ` Shown to agents in ${l.scope.stages.join(", ")} from their next run's snapshot until ${l.expiresAt?.slice(0, 10)}.` : ""}`);
    if (sub === "approve" && l.state === "active" && l.target !== "memory-only") {
      let github: GitHubRepo | undefined;
      try { const t = pullRequestTarget(repo, lc.config.github); github = process.env.GITHUB_TOKEN ? new GitHubRepo(t.owner, t.repo, process.env.GITHUB_TOKEN, fetch, { apiBaseUrl: lc.config.github.apiBaseUrl, webBaseUrl: lc.config.github.webBaseUrl }) : undefined; } catch { /* no remote */ }
      await promoteLesson(repo, l, { github, defaultBranch: lc.config.project.defaultBranch, dryRun: !!v["dry-run"], log: (m) => console.log(m) });
    }
    if (cfg.lessons.lessonsIssue && process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN) {
      try { await JiraClient.fromEnv(lc.config.jira.baseUrl).addComment(cfg.lessons.lessonsIssue, `[AgenticRig] Lesson ${id} is now ${l.state} (decided by ${by}${comment ? `: ${comment}` : ""}).`); } catch { /* best effort */ }
    }
    return 0;
  } catch (e) {
    if (e instanceof LessonError) { console.error(e.message); return 3; }
    throw e;
  }
}

main().then((code) => process.exit(code), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

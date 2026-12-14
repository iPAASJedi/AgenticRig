#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig } from "./config/load.js";
import { GateId, type StageId } from "./config/schema.js";
import { DryRunRunner } from "./agents/dryRun.js";
import { SdkAgentRunner } from "./agents/runner.js";
import { AuditLog } from "./evidence/audit.js";
import { AutoApproveGate, FileGate, InteractiveGate, type GateService } from "./gates/gates.js";
import { GitHubRepo, pullRequestTarget } from "./integrations/github/client.js";
import { JiraClient } from "./integrations/jira/client.js";
import { Orchestrator } from "./orchestrator/orchestrator.js";
import { ensureHarnessDir, harnessDir, loadState, runDir } from "./orchestrator/state.js";
import { currentUser } from "./util/exec.js";
import { doctor } from "./doctor.js";
import { validateFhirFiles } from "./fhir/cli.js";
import { ConfluenceClient } from "./integrations/confluence/client.js";
import { DryRunPlanRunner } from "./planning/dryRun.js";
import { Planner } from "./planning/planner.js";
import { PLAN_GATES, loadPlan, planDir, type PlanGateId } from "./planning/state.js";

const HELP = `AgenticRig: agents bring the power. The rig decides where it goes.

Usage:
  agenticrig plan <EPIC-KEY> [--brief <file>] [--repo <path>] [--interactive] [--dry-run [--yes]]
                                   requirements -> enhanced epic -> user stories -> Jira, with gates
  agenticrig publish <ISSUE-KEY> [--repo <path>]   bring the run's Confluence pages up to date (story, discovery, design, ADRs, delivery report)
  agenticrig report <ISSUE-KEY> [--repo <path>]    write the delivery report (DORA metrics, time, cost) now; also published at release approval
  agenticrig run <ISSUE-KEY> [--repo <path>] [--config <file>] [--interactive] [--dry-run [--yes]]
  agenticrig approve <ISSUE-KEY> <gate> --by <name> [--reject --comment "..."] [--repo <path>]
  agenticrig rework <ISSUE-KEY> --from <stage> --by <name> --reason "..." [--repo <path>]
                                   send a run back to a stage after its gates were approved; later stages run again
  agenticrig status <ISSUE-KEY> [--repo <path>]
  agenticrig kill [<ISSUE-KEY>] [--repo <path>]     stop runs before their next step
  agenticrig verify-audit <ISSUE-KEY> [--repo <path>]
  agenticrig doctor [--repo <path>] [--config <file>]
  agenticrig validate-fhir <file...> [--server <base>] [--jar <validator_cli.jar>] [--profile <url>] [--ig <pkg#ver>] [--json]
                                   FHIR R4 checks; --json prints an OperationOutcome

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
    },
  });
  const [cmd, key, gateArg] = positionals;
  if (!cmd || values.help) { console.log(HELP); return 0; }

  const harnessRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  loadDotEnv(harnessRoot);
  const repo = resolve(values.repo ?? process.cwd());
  const configPath = values.config ?? (existsSync(join(repo, "agenticrig.config.yaml")) ? join(repo, "agenticrig.config.yaml") : join(harnessRoot, "agenticrig.config.yaml"));

  if (cmd === "doctor") return doctor(configPath, repo);
  if (cmd === "validate-fhir") {
    return validateFhirFiles(positionals.slice(1), {
      server: values.server ?? process.env.FHIR_VALIDATE_URL, jar: values.jar ?? process.env.FHIR_VALIDATOR_JAR,
      profile: values.profile, igs: values.ig, tx: process.env.FHIR_TX, json: !!values.json,
    });
  }
  if (cmd === "kill") {
    ensureHarnessDir(repo);
    if (key) mkdirSync(runDir(repo, key), { recursive: true });
    const target = key ? join(runDir(repo, key), "KILL") : join(harnessDir(repo), "KILL");
    writeFileSync(target, `killed by ${currentUser(repo)} at ${new Date().toISOString()}\n`);
    console.log(`Kill switch set: ${target}. Delete the file to allow runs again.`);
    return 0;
  }
  if (!key) { console.error("Missing <ISSUE-KEY>.\n\n" + HELP); return 2; }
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
    return r.ok ? 0 : 1;
  }
  if (cmd === "approve") {
    const gate = GateId.parse(gateArg);
    // Terminals and chat apps turn quotes into curly ones; an approver's name never contains quote marks.
    if (values.by) values.by = values.by.replace(/[\u201C\u201D\u2018\u2019"'`]/g, "").trim();
    if (!values.by) { console.error("--by <name> is required: approvals carry a person's identity."); return 2; }
    const isPlan = (PLAN_GATES as string[]).includes(gate);
    const s = isPlan ? loadPlan(repo, key) : loadState(repo, key);
    if (s?.tier === "high" && s.requestedBy === values.by) {
      console.error(`Separation of duties: ${values.by} started this high-risk run and cannot approve its gates.`);
      return 3;
    }
    FileGate.decide(isPlan ? planDir(repo, key) : runDir(repo, key), gate, { status: values.reject ? "rejected" : "approved", by: values.by, comment: values.comment });
    if (!isPlan && s) {
      // Show the decision in Jira and Confluence now, not only when the run is next started.
      try {
        const lc = loadConfig(configPath);
        const jira = process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN ? JiraClient.fromEnv(lc.config.jira.baseUrl) : undefined;
        const confluence = jira && lc.config.confluence?.enabled ? ConfluenceClient.fromEnv(lc.config.confluence.baseUrl ?? lc.config.jira.baseUrl) : undefined;
        const orch = new Orchestrator(lc, { runner: new DryRunRunner(key), gate: new FileGate(runDir(repo, key)), jira, confluence, repo, dryRun: !jira, log: (m) => console.log(m) });
        await orch.recordDecision(key, gate, { status: values.reject ? "rejected" : "approved", by: values.by, at: new Date().toISOString(), comment: values.comment });
        if (jira) console.log(`Recorded on ${key} in Jira${confluence ? " and Confluence" : ""}.`);
      } catch (e) {
        console.log(`Decision saved; Jira and Confluence will show it when the run continues (${e instanceof Error ? e.message : e}).`);
      }
    }
    console.log(`Gate ${gate} ${values.reject ? "rejected" : "approved"} by ${values.by}. Nothing runs until you continue with: agenticrig ${isPlan ? "plan" : "run"} ${key}${repo !== process.cwd() ? ` --repo ${values.repo ?? repo}` : ""}`);
    return 0;
  }
  if (cmd === "rework") {
    if (values.by) values.by = values.by.replace(/[\u201C\u201D\u2018\u2019"'`]/g, "").trim();
    if (!key || !values.from || !values.by || !values.reason?.trim()) {
      console.error('Usage: agenticrig rework <ISSUE-KEY> --from <stage> --by <name> --reason "why"   (every option is required)');
      return 2;
    }
    const lc = loadConfig(configPath);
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
    const lc = loadConfig(configPath);
    const jira = process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN ? JiraClient.fromEnv(lc.config.jira.baseUrl) : undefined;
    const confluence = jira && lc.config.confluence?.enabled ? ConfluenceClient.fromEnv(lc.config.confluence.baseUrl ?? lc.config.jira.baseUrl) : undefined;
    const orch = new Orchestrator(lc, { runner: new DryRunRunner(key), gate: new FileGate(runDir(repo, key)), jira, confluence, repo, dryRun: !jira, log: (m) => console.log(m) });
    const r = await orch.deliveryReport(key);
    if (!r) { console.error(`No run for ${key} in ${repo}.`); return 1; }
    console.log(`Delivery report: ${r.markdownPath}${r.state.deliveryReport?.page ? `\nConfluence: ${r.state.deliveryReport.page.url}` : ""}`);
    return 0;
  }
  if (cmd === "publish") {
    const lc = loadConfig(configPath);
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
    const lc = loadConfig(configPath);
    const jira = dryRun ? undefined : JiraClient.fromEnv(lc.config.jira.baseUrl);
    const gate: GateService = values.yes ? new AutoApproveGate() : values.interactive ? new InteractiveGate(currentUser(repo)) : new FileGate(planDir(repo, key));
    const confluence = !dryRun && lc.config.confluence?.enabled ? ConfluenceClient.fromEnv(lc.config.confluence.baseUrl ?? lc.config.jira.baseUrl) : undefined;
    const planner = new Planner(lc, { runner: dryRun ? new DryRunPlanRunner() : new SdkAgentRunner(), gate, jira, confluence, repo, dryRun, brief: values.brief, log: (m) => console.log(m) });
    const p = await planner.plan(key);
    console.log(`\nResult: ${p.status}${p.reason && p.status !== "previewed" ? ` (${p.reason})` : ""}. Evidence: ${planDir(repo, key)}`);
    return ["published", "previewed", "waiting-gate"].includes(p.status) ? 0 : 1;
  }
  if (cmd === "run") {
    const dryRun = !!values["dry-run"];
    if (values.yes && !dryRun) { console.error("--yes auto-approves gates and is only allowed with --dry-run."); return 2; }
    const lc = loadConfig(configPath);
    const cfg = lc.config;
    const jira = dryRun ? undefined : JiraClient.fromEnv(cfg.jira.baseUrl);
    const target = pullRequestTarget(repo, cfg.github);
    for (const w of target.warnings) console.log(`Note: ${w}`);
    const [owner, name] = [target.owner, target.repo];
    const github = dryRun ? undefined : new GitHubRepo(owner, name);
    const gate: GateService = values.yes ? new AutoApproveGate() : values.interactive ? new InteractiveGate(currentUser(repo)) : new FileGate(runDir(repo, key));
    const orch = new Orchestrator(lc, {
      runner: dryRun ? new DryRunRunner(key) : new SdkAgentRunner(),
      gate, jira, github, repo, dryRun, log: (m) => console.log(m),
      confluence: !dryRun && cfg.confluence?.enabled ? ConfluenceClient.fromEnv(cfg.confluence.baseUrl ?? cfg.jira.baseUrl) : undefined,
    });
    const s = await orch.run(key);
    console.log(`\nResult: ${s.status}${s.reason ? ` (${s.reason})` : ""}. Evidence: ${runDir(repo, key)}`);
    return s.status === "done" || s.status === "waiting-gate" ? 0 : 1;
  }
  console.error(`Unknown command "${cmd}".\n\n${HELP}`);
  return 2;
}

main().then((code) => process.exit(code), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

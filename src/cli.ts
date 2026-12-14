#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig } from "./config/load.js";
import { GateId } from "./config/schema.js";
import { DryRunRunner } from "./agents/dryRun.js";
import { SdkAgentRunner } from "./agents/runner.js";
import { AuditLog } from "./evidence/audit.js";
import { AutoApproveGate, FileGate, InteractiveGate, type GateService } from "./gates/gates.js";
import { GitHubRepo } from "./integrations/github/client.js";
import { JiraClient } from "./integrations/jira/client.js";
import { Orchestrator } from "./orchestrator/orchestrator.js";
import { ensureHarnessDir, harnessDir, loadState, runDir } from "./orchestrator/state.js";
import { currentUser } from "./util/exec.js";
import { doctor } from "./doctor.js";
import { validateFhirFiles } from "./fhir/cli.js";

const HELP = `AgenticRig: agents bring the power. The rig decides where it goes.

Usage:
  agenticrig run <ISSUE-KEY> [--repo <path>] [--config <file>] [--interactive] [--dry-run [--yes]]
  agenticrig approve <ISSUE-KEY> <gate> --by <name> [--reject --comment "..."] [--repo <path>]
  agenticrig status <ISSUE-KEY> [--repo <path>]
  agenticrig kill [<ISSUE-KEY>] [--repo <path>]     stop runs before their next step
  agenticrig verify-audit <ISSUE-KEY> [--repo <path>]
  agenticrig doctor [--repo <path>] [--config <file>]
  agenticrig validate-fhir <file...> [--server <base>] [--jar <validator_cli.jar>] [--profile <url>] [--ig <pkg#ver>] [--json]
                                   FHIR R4 checks; --json prints an OperationOutcome

Gates: ${GateId.options.join(", ")}
Environment: see .env.example (ANTHROPIC_API_KEY or a cloud provider, JIRA_*, GITHUB_TOKEN).`;

function loadDotEnv(root: string): void {
  const p = join(root, ".env");
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: "string" }, config: { type: "string" }, by: { type: "string" }, comment: { type: "string" },
      reject: { type: "boolean" }, "dry-run": { type: "boolean" }, yes: { type: "boolean" }, interactive: { type: "boolean" },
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
    const s = loadState(repo, key);
    if (!s) { console.log(`No run for ${key} in ${repo}.`); return 1; }
    console.log(`${s.runId} | ${s.status}${s.reason ? ` | ${s.reason}` : ""}\ntier ${s.tier} (${s.tierReasons.join("; ")}) | branch ${s.branch} | cost $${s.costUsd.toFixed(2)}`);
    for (const [id, st] of Object.entries(s.stages)) console.log(`  ${id.padEnd(10)} ${st!.status.padEnd(8)} attempts ${st!.attempts} $${st!.costUsd.toFixed(2)}${st!.denials?.length ? ` guard-blocks ${st!.denials.length}` : ""}`);
    for (const [g, st] of Object.entries(s.gates)) console.log(`  gate ${g.padEnd(8)} ${st!.status}${st!.by ? ` by ${st!.by}` : ""}`);
    if (s.pullRequestUrl) console.log(`  PR: ${s.pullRequestUrl}`);
    return 0;
  }
  if (cmd === "verify-audit") {
    const r = AuditLog.verify(join(runDir(repo, key), "audit.jsonl"));
    console.log(r.ok ? `Audit chain intact (${r.records} records).` : `Audit chain BROKEN at record ${r.brokenAt}.`);
    return r.ok ? 0 : 1;
  }
  if (cmd === "approve") {
    const gate = GateId.parse(gateArg);
    if (!values.by) { console.error("--by <name> is required: approvals carry a person's identity."); return 2; }
    const s = loadState(repo, key);
    if (s?.tier === "high" && s.requestedBy === values.by) {
      console.error(`Separation of duties: ${values.by} started this high-risk run and cannot approve its gates.`);
      return 3;
    }
    FileGate.decide(runDir(repo, key), gate, { status: values.reject ? "rejected" : "approved", by: values.by, comment: values.comment });
    console.log(`Gate ${gate} ${values.reject ? "rejected" : "approved"} by ${values.by}. Continue with: agenticrig run ${key}`);
    return 0;
  }
  if (cmd === "run") {
    const dryRun = !!values["dry-run"];
    if (values.yes && !dryRun) { console.error("--yes auto-approves gates and is only allowed with --dry-run."); return 2; }
    const lc = loadConfig(configPath);
    const cfg = lc.config;
    const jira = dryRun ? undefined : JiraClient.fromEnv(cfg.jira.baseUrl);
    const [owner, name] = (process.env.GITHUB_REPOSITORY ?? `${cfg.github.owner}/${cfg.github.repo}`).split("/");
    const github = dryRun ? undefined : new GitHubRepo(owner, name);
    const gate: GateService = values.yes ? new AutoApproveGate() : values.interactive ? new InteractiveGate(currentUser(repo)) : new FileGate(runDir(repo, key));
    const orch = new Orchestrator(lc, {
      runner: dryRun ? new DryRunRunner(key) : new SdkAgentRunner(),
      gate, jira, github, repo, dryRun, log: (m) => console.log(m),
    });
    const s = await orch.run(key);
    console.log(`\nResult: ${s.status}${s.reason ? ` (${s.reason})` : ""}. Evidence: ${runDir(repo, key)}`);
    return s.status === "done" || s.status === "waiting-gate" ? 0 : 1;
  }
  console.error(`Unknown command "${cmd}".\n\n${HELP}`);
  return 2;
}

main().then((code) => process.exit(code), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

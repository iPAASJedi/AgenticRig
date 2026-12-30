import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, resolveAsset, skillsFor, type LoadedConfig } from "./config/load.js";
import { JiraClient } from "./integrations/jira/client.js";
import { customHeaders, modelAccessError } from "./agents/modelErrors.js";
import { ConfluenceClient } from "./integrations/confluence/client.js";
import { pullRequestTarget } from "./integrations/github/client.js";
import { git } from "./util/exec.js";
import type { SandboxConfig } from "./config/schema.js";

type Report = { ok: (m: string) => void; warn: (m: string) => void; fail: (m: string) => void };

/** The command sandbox is a guardrail: report whether it can start here, before a run depends on it. */
export async function checkSandbox(sb: SandboxConfig, envAllow: string[], r: Report): Promise<void> {
  const env = `environment allow-listed${envAllow.length ? ` (+ ${envAllow.join(", ")})` : ""}`;
  if (!sb.enabled) {
    r.warn(`Command sandbox: off (guardrails.sandbox.enabled is false). Agent-written tests run with full network and file access; ${env}`);
    return;
  }
  const missing = sb.failIfUnavailable ? r.fail : r.warn;
  try {
    const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
    if (!SandboxManager.isSupportedPlatform()) return missing(`Command sandbox: not supported on ${process.platform}; run the harness on macOS or Linux, or in a container with no network`);
    const deps = SandboxManager.checkDependencies();
    if (deps.errors.length) return missing(`Command sandbox: ${deps.errors.join("; ")}${process.platform === "linux" ? " (install bubblewrap and socat)" : ""}`);
    r.ok(`Command sandbox: on (${process.platform === "darwin" ? "Seatbelt" : "bubblewrap"}) for agent shell commands and command sensors; network: ${sb.allowedDomains.length ? sb.allowedDomains.join(", ") : "none"}; ${env}`);
    for (const w of deps.warnings) r.warn(`Command sandbox: ${w}`);
  } catch (e) {
    missing(`Command sandbox: @anthropic-ai/sandbox-runtime could not be loaded (${e instanceof Error ? e.message.split("\n")[0] : e}). Run npm install`);
  }
}

/** Pre-flight checks: config, model access, Jira connection, GitHub token, target repo. */
export async function doctor(configPath: string, repo: string): Promise<number> {
  let bad = 0;
  const ok = (m: string) => console.log(`  ok    ${m}`);
  const warn = (m: string) => console.log(`  warn  ${m}`);
  const fail = (m: string) => { bad++; console.log(`  FAIL  ${m}`); };

  console.log("AgenticRig doctor");
  let lc: LoadedConfig | undefined;
  try {
    lc = await loadConfig(configPath);
    ok(`config ${configPath}: ${lc.config.stages.length} stages, packs: ${lc.packs.map((p) => p.name).join(", ") || "none"}`);
    for (const st of lc.config.stages) {
      if (!existsSync(resolveAsset(lc.root, st.prompt))) fail(`prompt for ${st.id} missing: ${st.prompt}`);
      for (const n of st.sensors) if (!lc.config.sensors[n]) fail(`stage ${st.id} uses unknown sensor "${n}"`);
    }
    const perStage = [...lc.config.stages.map((s) => s.id), "requirements", "epic", "stories"].map((id) => `${id} ${skillsFor(lc!, id).length}`);
    ok(`skills: ${lc.skills.length} from packs; per stage: ${perStage.join(", ")}`);
    const pre = lc.config.project.promptPreamble;
    if (pre && !existsSync(resolveAsset(lc.root, pre))) fail(`prompt preamble missing: ${pre}`);
    else if (pre) ok(`prompt preamble: ${pre}`);
    for (const [stage, prompt] of Object.entries(lc.config.planning.prompts)) if (!existsSync(resolveAsset(lc.root, prompt))) fail(`planning prompt for ${stage} missing: ${prompt}`);
    ok(`planning: NFR categories ${lc.config.planning.requiredNfrCategories.join(", ")}; stories up to ${lc.config.planning.maxStoryPoints} points; published as ${lc.config.planning.storyIssueType}`);
    const mem = lc!.config.memory;
    ok(mem.enabled
      ? `Agent memory: on${existsSync(join(repo, ".agenticrig", "memory", "OFF")) ? " but switched OFF (agenticrig memory on)" : ""}; pitfalls up to ${mem.episodes.pushLimit}, lessons up to ${mem.lessons.showLimit} per stage; reflection after ${mem.reflection.afterRuns || "no"} run(s), schedule "${mem.reflection.schedule}"${mem.lessons.lessonsIssue ? `; proposals on ${mem.lessons.lessonsIssue}` : ""}. Details: agenticrig memory show`
      : `Agent memory: off (memory.enabled is false)${mem.record ? "; episodes are still recorded, so turning it on starts with history" : ""}`);
    await checkSandbox(lc.config.guardrails.sandbox, lc.config.guardrails.agentEnvAllow, { ok, warn, fail });
  } catch (e) {
    fail(`config: ${e instanceof Error ? e.message : e}`);
  }

  const e = process.env;
  let jiraAuthFailed = false;
  const sources = JSON.parse(e.AGENTICRIG_ENV_SOURCES ?? "{}") as Record<string, string>;
  const from = (k: string) => (e[k] ? sources[k] ?? "shell" : "not set");
  ok(`credentials: ${["ANTHROPIC_API_KEY", "ANTHROPIC_CUSTOM_HEADERS", "JIRA_EMAIL", "JIRA_API_TOKEN", "JIRA_BASE_URL", "GITHUB_TOKEN", "GITHUB_REPOSITORY"].map((k) => `${k} ${from(k)}`).join("; ")}`);
  for (const [k, v] of Object.entries(sources)) if (v.startsWith("shell (overrides")) warn(`${k} is set in your shell and overrides .env. Run: unset ${k}`);
  if (e.ANTHROPIC_API_KEY) {
    // A real call (listing models costs nothing) catches wrong keys, workspace-less keys and billing before a run does.
    try {
      const base = (e.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, "");
      const res = await fetch(`${base}/v1/models?limit=1`, { headers: { "x-api-key": e.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", ...customHeaders(e) }, signal: AbortSignal.timeout(15000) });
      if (res.ok) ok(`model access: API key accepted${customHeaders(e)["anthropic-workspace-id"] ? ` (workspace ${customHeaders(e)["anthropic-workspace-id"]})` : ""}`);
      else {
        const text = (await res.text().catch(() => "")).slice(0, 300);
        fail(`model access: API returned ${res.status}: ${text}`);
        const hint = modelAccessError(`API Error: ${res.status} ${text}`);
        if (hint) warn(hint);
      }
    } catch (err) {
      warn(`model access: key set, but the API could not be reached (${err instanceof Error ? err.message : err})`);
    }
  }
  else if (e.CLAUDE_CODE_USE_BEDROCK === "1") ok("model access: Amazon Bedrock (CLAUDE_CODE_USE_BEDROCK=1)");
  else if (e.CLAUDE_CODE_USE_VERTEX === "1") ok("model access: Google Vertex AI (CLAUDE_CODE_USE_VERTEX=1)");
  else if (e.CLAUDE_CODE_USE_FOUNDRY === "1") ok("model access: Microsoft Foundry (CLAUDE_CODE_USE_FOUNDRY=1)");
  else fail("model access: set ANTHROPIC_API_KEY or a cloud provider (see .env.example)");

  if (lc) {
    try {
      const me = await JiraClient.fromEnv(lc.config.jira.baseUrl).myself();
      ok(`Jira ${e.JIRA_BASE_URL || lc.config.jira.baseUrl}: signed in as ${me.displayName}`);
      ok(lc.config.jira.readComments
        ? `Jira comments: people's comments (up to ${lc.config.jira.maxComments}, not the harness's own) are screened and read by intake, discovery and planning`
        : "Jira comments: not read (jira.readComments is false); decisions must be in the issue description");
      const rep = lc.config.reporting;
      ok(rep.deliveryReport
        ? `Delivery report: at release approval; incidents ${rep.incidentJql ? "from reporting.incidentJql" : "not measured (set reporting.incidentJql for change fail rate)"}; human review cost ${rep.humanHourlyRateUsd !== undefined ? `at $${rep.humanHourlyRateUsd}/h` : "not included"}`
        : "Delivery report: off (reporting.deliveryReport is false); `agenticrig report <KEY>` still writes it");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      fail(`Jira: ${msg}`);
      if (/-> 401/.test(msg)) warn("Jira rejected the credentials. JIRA_EMAIL must be the Atlassian login that created the token; use a classic API token (id.atlassian.com > Security > Create API token, not 'with scopes'); no quotes or spaces in .env.");
      jiraAuthFailed = /-> 40[13]/.test(msg);
    }
    for (const { plugin } of lc.plugins) {
      await plugin.doctor?.(e, { ok, warn, fail });
    }
    const cf = lc?.config.confluence;
    if (cf?.enabled) {
      try {
        const sp = await ConfluenceClient.fromEnv(cf.baseUrl ?? lc!.config.jira.baseUrl).space(cf.spaceKey);
        ok(`Confluence: space ${cf.spaceKey} (id ${sp.id}); pages under ${cf.parentPageId ?? `home page ${sp.homepageId}`}; publishing ${Object.entries(cf.pages).filter(([, v]) => v).map(([k]) => k).join(", ")}`);
      } catch (err) {
        fail(`Confluence space ${cf.spaceKey}: ${err instanceof Error ? err.message : err}`);
        if (jiraAuthFailed) warn("Confluence answers unauthenticated requests with 404, so this is most likely the same credentials problem as Jira. Fix Jira first.");
      }
    } else ok("Confluence: not enabled (set confluence.enabled in the config to publish epic, story and design pages)");
    const target = pullRequestTarget(repo, lc.config.github, e);
    if (e.GITHUB_TOKEN) ok(`GitHub token set (pull requests open on ${target.owner}/${target.repo}, from the ${target.source})`);
    else warn("GITHUB_TOKEN not set: the harness will push the branch and print a link to open the PR yourself");
    for (const w of target.warnings) warn(w);
  }

  try {
    git(["rev-parse", "--is-inside-work-tree"], repo);
    ok(`target repo ${repo} (HEAD ${git(["rev-parse", "--short", "HEAD"], repo)})`);
    if (git(["status", "--porcelain"], repo) !== "") warn("target repo has uncommitted changes; commit or stash before a run");
  } catch {
    fail(`target repo ${repo} is not a git repository with at least one commit`);
  }
  console.log(bad ? `\n${bad} problem(s) to fix.` : "\nReady.");
  return bad ? 1 : 0;
}

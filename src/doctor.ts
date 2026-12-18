import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { loadConfig, resolveAsset, skillsFor, type LoadedConfig } from "./config/load.js";
import { JiraClient } from "./integrations/jira/client.js";
import { customHeaders, modelAccessError } from "./agents/modelErrors.js";
import { ConfluenceClient } from "./integrations/confluence/client.js";
import { pullRequestTarget } from "./integrations/github/client.js";
import { git } from "./util/exec.js";

/** Pre-flight checks: config, model access, Jira connection, GitHub token, target repo. */
export async function doctor(configPath: string, repo: string): Promise<number> {
  let bad = 0;
  const ok = (m: string) => console.log(`  ok    ${m}`);
  const warn = (m: string) => console.log(`  warn  ${m}`);
  const fail = (m: string) => { bad++; console.log(`  FAIL  ${m}`); };

  console.log("AgenticRig doctor");
  let lc: LoadedConfig | undefined;
  try {
    lc = loadConfig(configPath);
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
    if (lc.packs.some((p) => p.contentValidators.includes("fhir-r4"))) {
      ok("FHIR R4: built-in checks on (pre-write guard and fhir-r4 sensor)");
      if (e.FHIR_VALIDATE_URL) ok(`FHIR R4: $validate against ${e.FHIR_VALIDATE_URL}`);
      if (e.FHIR_VALIDATOR_JAR) {
        if (!existsSync(e.FHIR_VALIDATOR_JAR)) fail(`FHIR_VALIDATOR_JAR not found: ${e.FHIR_VALIDATOR_JAR} (run scripts/install-fhir-validator.sh)`);
        else if (spawnSync("java", ["-version"]).status !== 0) fail("FHIR_VALIDATOR_JAR is set but Java is not installed (needs Java 11+)");
        else ok(`FHIR R4: official validator ${e.FHIR_VALIDATOR_JAR}${e.FHIR_TX ? ` (terminology ${e.FHIR_TX})` : ""}`);
      }
      if (!e.FHIR_VALIDATE_URL && !e.FHIR_VALIDATOR_JAR) warn("FHIR R4: no terminology or profile validation; set FHIR_VALIDATOR_JAR or FHIR_VALIDATE_URL for full checks");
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

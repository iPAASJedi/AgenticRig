import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { loadConfig, resolveAsset, skillsFor, type LoadedConfig } from "./config/load.js";
import { JiraClient } from "./integrations/jira/client.js";
import { ConfluenceClient } from "./integrations/confluence/client.js";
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
  } catch (e) {
    fail(`config: ${e instanceof Error ? e.message : e}`);
  }

  const e = process.env;
  if (e.ANTHROPIC_API_KEY) ok("model access: ANTHROPIC_API_KEY set");
  else if (e.CLAUDE_CODE_USE_BEDROCK === "1") ok("model access: Amazon Bedrock (CLAUDE_CODE_USE_BEDROCK=1)");
  else if (e.CLAUDE_CODE_USE_VERTEX === "1") ok("model access: Google Vertex AI (CLAUDE_CODE_USE_VERTEX=1)");
  else if (e.CLAUDE_CODE_USE_FOUNDRY === "1") ok("model access: Microsoft Foundry (CLAUDE_CODE_USE_FOUNDRY=1)");
  else fail("model access: set ANTHROPIC_API_KEY or a cloud provider (see .env.example)");

  if (lc) {
    try {
      const me = await JiraClient.fromEnv(lc.config.jira.baseUrl).myself();
      ok(`Jira ${e.JIRA_BASE_URL || lc.config.jira.baseUrl}: signed in as ${me.displayName}`);
    } catch (err) {
      fail(`Jira: ${err instanceof Error ? err.message : err}`);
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
      }
    } else ok("Confluence: not enabled (set confluence.enabled in the config to publish epic, story and design pages)");
    if (e.GITHUB_TOKEN) ok(`GitHub token set (PRs open on ${e.GITHUB_REPOSITORY ?? `${lc.config.github.owner}/${lc.config.github.repo}`})`);
    else warn("GITHUB_TOKEN not set: the harness will push the branch and print a link to open the PR yourself");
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

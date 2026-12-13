import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, resolveAsset } from "./config/load.js";
import { JiraClient } from "./integrations/jira/client.js";
import { git } from "./util/exec.js";

/** Pre-flight checks: config, model access, Jira connection, GitHub token, target repo. */
export async function doctor(configPath: string, repo: string): Promise<number> {
  let bad = 0;
  const ok = (m: string) => console.log(`  ok    ${m}`);
  const warn = (m: string) => console.log(`  warn  ${m}`);
  const fail = (m: string) => { bad++; console.log(`  FAIL  ${m}`); };

  console.log("AgenticRig doctor");
  let lc;
  try {
    lc = loadConfig(configPath);
    ok(`config ${configPath}: ${lc.config.stages.length} stages, packs: ${lc.packs.map((p) => p.name).join(", ") || "none"}`);
    for (const st of lc.config.stages) {
      if (!existsSync(resolveAsset(lc.root, st.prompt))) fail(`prompt for ${st.id} missing: ${st.prompt}`);
      for (const n of st.sensors) if (!lc.config.sensors[n]) fail(`stage ${st.id} uses unknown sensor "${n}"`);
    }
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

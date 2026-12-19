import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitHubRepo } from "../src/integrations/github/client.js";
import { evaluateToolCall } from "../src/guards/policy.js";
import { tempRepo } from "./helpers.js";

const files = (repo: string) => execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], { cwd: repo, encoding: "utf8" }).trim().split("\n");

test("the build commit holds the change, never the harness evidence, whether or not .agenticrig is ignored", () => {
  for (const ignored of [true, false]) {
    const repo = tempRepo();
    if (ignored) { writeFileSync(join(repo, ".gitignore"), ".agenticrig\n"); execFileSync("git", ["add", "-A"], { cwd: repo }); execFileSync("git", ["-c", "user.email=a@example.com", "-c", "user.name=a", "commit", "-qm", "ignore"], { cwd: repo }); }
    mkdirSync(join(repo, ".agenticrig", "runs"), { recursive: true });
    writeFileSync(join(repo, ".agenticrig", "runs", "state.json"), "{}");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "matcher.ts"), "export {};\n");
    assert.ok(GitHubRepo.commitAll(repo, "X-1: change"), `commit made (ignored=${ignored})`);
    assert.deepEqual(files(repo), ["src/matcher.ts"]);
  }
});

test("cd into the repository is allowed before an allowed command; cd anywhere else is not", () => {
  const policy = { stage: "test", cwd: "/Users/me/SDLC Agent/MyHealthApp", writeScope: ["test/**"], bashAllow: ["npm test", "npm run typecheck"], protectedPaths: [], contentSensors: [] };
  const run = (command: string) => evaluateToolCall("Bash", { command }, policy);
  assert.equal(run('cd "/Users/me/SDLC Agent/MyHealthApp" && npm test').allow, true);
  assert.equal(run("cd src && npm run typecheck").allow, true);
  assert.match((run("cd /tmp && npm test") as { reason: string }).reason, /leaves the repository/);
  assert.equal(run("cd ~ && npm test").allow, false);
  assert.equal(run('cd "/Users/me/SDLC Agent/MyHealthApp" && rm -rf src').allow, false, "the commands after cd are still checked");
});

test("pull requests go to the repository the branch is pushed to, whatever GITHUB_REPOSITORY says", async () => {
  const { parseGitHubRemote, pullRequestTarget } = await import("../src/integrations/github/client.js");
  assert.deepEqual(parseGitHubRemote("https://github.com/iPAASJedi/MyHealthApp.git"), { owner: "iPAASJedi", repo: "MyHealthApp" });
  assert.deepEqual(parseGitHubRemote("git@github.com:iPAASJedi/MyHealthApp.git"), { owner: "iPAASJedi", repo: "MyHealthApp" });
  assert.equal(parseGitHubRemote("https://gitlab.com/a/b.git"), null);
  const repo = tempRepo();
  execFileSync("git", ["remote", "add", "origin", "https://github.com/iPAASJedi/MyHealthApp.git"], { cwd: repo });
  const t = pullRequestTarget(repo, { owner: "iPAASJedi", repo: "MyHealthApp" }, { GITHUB_REPOSITORY: "iPAASJedi/AgenticRig" });
  assert.deepEqual([t.owner, t.repo, t.source], ["iPAASJedi", "MyHealthApp", "origin remote"]);
  assert.match(t.warnings[0], /GITHUB_REPOSITORY is iPAASJedi\/AgenticRig but this repository's origin is iPAASJedi\/MyHealthApp; using origin/);
  const noOrigin = pullRequestTarget(tempRepo(), { owner: "o", repo: "cfg" }, {});
  assert.deepEqual([noOrigin.repo, noOrigin.source, noOrigin.warnings.length], ["cfg", "config", 0]);
});

test("after the release stage, the release notes are committed and pushed to the pull request branch", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { loadConfig } = await import("../src/config/load.js");
  const { Orchestrator } = await import("../src/orchestrator/orchestrator.js");
  const { DryRunRunner } = await import("../src/agents/dryRun.js");
  const { AutoApproveGate } = await import("../src/gates/gates.js");
  const { AuditLog } = await import("../src/evidence/audit.js");
  const { HARNESS_ROOT } = await import("./helpers.js");
  const repo = tempRepo();
  const remote = mkdtempSync(join(tmpdir(), "remote-"));
  execFileSync("git", ["init", "-q", "--bare"], { cwd: remote });
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
  g("remote", "add", "origin", remote);
  g("checkout", "-q", "-b", "agenticrig/X-1-notes");
  mkdirSync(join(repo, "docs", "agenticrig", "X-1"), { recursive: true });
  writeFileSync(join(repo, "docs", "agenticrig", "X-1", "release-notes.md"), "# Release notes\n\n## Rollback\n\nSet MATCHER=legacy.\n");
  mkdirSync(join(repo, ".agenticrig", "runs", "X-1"), { recursive: true });
  writeFileSync(join(repo, ".agenticrig", "runs", "X-1", "state.json"), "{}");
  const lc = await loadConfig(`${HARNESS_ROOT}agenticrig.config.yaml`);
  const logs: string[] = [];
  const orch = new Orchestrator(lc, { runner: new DryRunRunner("X-1"), gate: new AutoApproveGate(), repo, dryRun: false, github: {} as never, log: (m) => logs.push(m) });
  (orch as unknown as { audit: unknown }).audit = new AuditLog(join(repo, ".agenticrig", "runs", "X-1", "audit.jsonl"));
  const s = { issueKey: "X-1", runId: "R1", branch: "agenticrig/X-1-notes", pullRequestUrl: "https://github.com/o/r/pull/1" };
  await (orch as unknown as { afterStage: (st: string, s: unknown, i: unknown) => Promise<void> }).afterStage("release", s, { key: "X-1", summary: "x" });
  assert.deepEqual(files(repo), ["docs/agenticrig/X-1/release-notes.md"], "notes committed, evidence left out");
  assert.match(g("log", "-1", "--format=%s"), /^X-1: release notes$/);
  assert.equal(execFileSync("git", ["log", "-1", "--format=%s", "agenticrig/X-1-notes"], { cwd: remote, encoding: "utf8" }).trim(), "X-1: release notes", "pushed");
  assert.equal(g("status", "--porcelain", "--", "docs"), "", "nothing left uncommitted");
  assert.match(logs.join("\n"), /Release notes committed \([0-9a-f]{7}\) and pushed to https:\/\/github.com\/o\/r\/pull\/1/);
});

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

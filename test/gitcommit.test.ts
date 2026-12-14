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

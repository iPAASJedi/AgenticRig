import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config/load.js";
import { agentEnv, commandEnv } from "../src/guards/env.js";
import { agentSandbox, resetSandbox, sandboxLoader, wrapForSandbox, type SandboxPolicy } from "../src/guards/sandbox.js";
import { runSensor } from "../src/sensors/runner.js";
import { HARNESS_ROOT, tempRepo } from "./helpers.js";

const POLICY: SandboxPolicy = { enabled: true, failIfUnavailable: true, allowedDomains: [], allowLocalBinding: true, denyRead: [] };

test("SB1: agent environment is an allow-list, and harness credentials never pass", () => {
  const env = agentEnv({
    PATH: "/usr/bin", HOME: "/home/dev", LC_ALL: "C", ANTHROPIC_API_KEY: "sk-ant-test", AWS_REGION: "us-east-1",
    CLAUDE_CODE_USE_BEDROCK: "1", STRIPE_SECRET_KEY: "sk_live_x", DATABASE_URL: "postgres://u:p@h/db", MY_TOOL_HOME: "/opt/tool",
    GITHUB_TOKEN: "ghp_x", JIRA_API_TOKEN: "ATATT_x", CONFLUENCE_API_TOKEN: "c_x", AGENTICRIG_ENV_SOURCES: "{}",
  }, ["MY_TOOL_HOME", "GITHUB_TOKEN"]);
  for (const k of ["PATH", "HOME", "LC_ALL", "ANTHROPIC_API_KEY", "AWS_REGION", "CLAUDE_CODE_USE_BEDROCK", "MY_TOOL_HOME"]) assert.ok(env[k], `${k} should pass`);
  for (const k of ["STRIPE_SECRET_KEY", "DATABASE_URL", "GITHUB_TOKEN", "JIRA_API_TOKEN", "CONFLUENCE_API_TOKEN", "AGENTICRIG_ENV_SOURCES"]) {
    assert.equal(env[k], undefined, `${k} must not reach agents (listing a harness variable in agentEnvAllow does not help)`);
  }
  assert.equal(env.CLAUDE_AGENT_SDK_CLIENT_APP, "agenticrig/0.1.0");
});

test("SB2: command sensors get no model or harness credentials", () => {
  const env = commandEnv({ PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk", AWS_SECRET_ACCESS_KEY: "s", AWS_REGION: "us-east-1", CLAUDE_CODE_OAUTH_TOKEN: "t", GH_TOKEN: "g", JAVA_HOME: "/jdk" });
  assert.deepEqual(Object.keys(env).sort(), ["AWS_REGION", "JAVA_HOME", "PATH"]);
});

test("SB3: agent sandbox settings are strict: no network, no unsandboxed retries, git and harness state read-only", () => {
  const repo = tempRepo();
  writeFileSync(join(repo, ".env"), "X=1\n");
  writeFileSync(join(repo, ".env.local"), "Y=1\n");
  assert.equal(agentSandbox({ ...POLICY, enabled: false }, repo, {}), undefined);
  const s = agentSandbox(POLICY, repo, { ANTHROPIC_API_KEY: "sk", PATH: "/usr/bin" })!;
  assert.equal(s.enabled, true);
  assert.equal(s.failIfUnavailable, true);
  assert.equal(s.allowUnsandboxedCommands, false, "the agent must not be able to retry outside the sandbox");
  assert.equal(s.autoAllowBashIfSandboxed, false, "sandboxing must not approve commands; the guard still decides");
  assert.deepEqual(s.network?.allowedDomains, []);
  assert.equal(s.network?.strictAllowlist, true);
  for (const p of [".git", ".agenticrig", ".claude"]) assert.ok(s.filesystem?.denyWrite?.includes(join(repo, p)), `${p} must be read-only`);
  for (const p of [".env", ".env.local"]) assert.ok(s.filesystem?.denyRead?.includes(join(repo, p)), `${p} must be unreadable`);
  assert.deepEqual(s.credentials?.envVars, [{ name: "ANTHROPIC_API_KEY", mode: "deny" }], "model credentials are removed from shell commands");
});

test("SB4: the shipped config turns the sandbox on and refuses to run without it", async () => {
  const lc = await loadConfig(`${HARNESS_ROOT}agenticrig.config.yaml`);
  const sb = lc.config.guardrails.sandbox;
  assert.equal(sb.enabled, true);
  assert.equal(sb.failIfUnavailable, true);
  assert.deepEqual(sb.allowedDomains, []);
});

test("SB5: a command sensor that cannot be sandboxed fails rather than running unsandboxed", async () => {
  const repo = tempRepo();
  const real = sandboxLoader.load;
  sandboxLoader.load = async () => { throw new Error("module missing"); };
  try {
    const ctx = { cwd: repo, issueKey: "X-1", baseRef: "HEAD", allowedScope: ["**"], packSensors: [], stageScope: ["**"], stageSnapshot: new Map(), sandbox: POLICY };
    const r = await runSensor("tests-green", { type: "command", command: "touch ran.txt", expect: "pass", optional: true, timeoutSec: 10 }, ctx);
    assert.equal(r.ok, false);
    assert.equal(r.optional, false, "an unsafe sensor cannot be waved through as optional");
    assert.match(r.details, /sandbox is not available/);
    assert.equal(existsSync(join(repo, "ran.txt")), false, "the command must not have run");

    const soft = await wrapForSandbox("echo hi", repo, { ...POLICY, failIfUnavailable: false });
    assert.ok(soft.ok && !soft.sandboxed && /unsandboxed/.test(soft.note ?? ""), "failIfUnavailable: false runs unsandboxed and says so");
  } finally {
    sandboxLoader.load = real;
  }
});

test("SB6: inside the sandbox a command can write the repo but not .git, cannot read .env and has no network", async (t) => {
  const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
  if (!SandboxManager.isSupportedPlatform() || SandboxManager.checkDependencies().errors.length) {
    t.skip("sandbox dependencies not installed here (bubblewrap and socat on Linux)");
    return;
  }
  const repo = tempRepo();
  writeFileSync(join(repo, ".env"), "SECRET=1\n");
  const ctx = { cwd: repo, issueKey: "X-1", baseRef: "HEAD", allowedScope: ["**"], packSensors: [], stageScope: ["**"], stageSnapshot: new Map(), sandbox: POLICY };
  const run = (command: string) => runSensor("probe", { type: "command", command, expect: "pass", optional: false, timeoutSec: 30 }, ctx);
  try {
    assert.equal((await run("touch ok.txt")).ok, true, "writes inside the repository work");
    assert.equal((await run("touch .git/planted")).ok, false, "git internals are read-only");
    assert.equal((await run("cat .env")).ok, false, ".env is unreadable");
    assert.equal((await run("node -e \"require('https').get('https://example.com',()=>process.exit(0)).on('error',()=>process.exit(1))\"")).ok, false, "no network");
    process.env.GITHUB_TOKEN = "ghp_probe";
    assert.equal((await run('test -z "$GITHUB_TOKEN"')).ok, true, "harness tokens are not in the environment");
  } finally {
    delete process.env.GITHUB_TOKEN;
    await resetSandbox();
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { validationReport } from "../src/orchestrator/validation.js";
import { GitHubRepo } from "../src/integrations/github/client.js";
import { evaluateToolCall } from "../src/guards/policy.js";
import { markdownToAdf } from "../src/integrations/jira/adf.js";

const ok = (name: string) => ({ name, ok: true, optional: false, details: "" });
const bad = (name: string, details: string) => ({ name, ok: false, optional: false, details });

test("a passed stage reports every check, and what earlier attempts got wrong", () => {
  const md = validationReport({ stage: "build", outcome: "passed", attempts: 2, maxAttempts: 3, runId: "R1",
    results: [ok("tests-green"), ok("drift"), ok("secrets"), ok("pack-patterns")],
    history: [{ attempt: 1, failed: [bad("tests-green", "3 failing: AC6 typo goes to review\nexpected review got matched"), bad("drift", "package.json changed but is outside the agreed file plan.")], denials: 1 }] });
  assert.match(md, /Validation passed: build\*\* \(attempt 2 of 3\)/);
  assert.match(md, /\| tests-green \| passed \|/);
  assert.match(md, /Attempt 1: tests-green \(3 failing: AC6 typo goes to review\); drift \(package.json changed/);
  assert.match(md, /1 action\(s\) blocked by the guard/);
  const adf = markdownToAdf(md);
  assert.ok(adf.content.some((n) => n.type === "table"), "renders as a Jira table");
});

test("a failed stage reports the failing checks and says a person is needed", () => {
  const md = validationReport({ stage: "test", outcome: "failed", attempts: 3, maxAttempts: 3, runId: "R1",
    results: [bad("tests-red", "Expected the test command to fail, but it passed."), ok("drift")],
    history: [1, 2, 3].map((attempt) => ({ attempt, failed: [bad("tests-red", "Expected the test command to fail, but it passed.")], denials: 0 })) });
  assert.match(md, /Validation failed: test\*\* after 3 attempts\. The run has stopped and needs a person/);
  assert.match(md, /\| tests-red \| failed \| Expected the test command to fail/);
  assert.match(md, /Attempt 1: tests-red/);
  assert.doesNotMatch(md, /Attempt 3:/, "the last attempt is the table itself");
});

test("pull requests: an existing one is reused on retry; a 403 explains the token permissions", async () => {
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const gh = (f: (url: string, init?: RequestInit) => Response) => {
    const r = new GitHubRepo("iPAASJedi", "MyHealthApp", "t", (async (u: string | URL | Request, i?: RequestInit) => f(String(u), i)) as typeof fetch);
    return r.openPullRequest({ head: "agenticrig/X-1", base: "main", title: "t", body: "b", draft: false });
  };
  let patched: { url: string; body: any } | undefined;
  const existing = await gh((url, init) => {
    if (init?.method === "POST") return reply(422, { message: "Validation Failed", errors: [{ message: "A pull request already exists for iPAASJedi:agenticrig/X-1." }] });
    if (init?.method === "PATCH") { patched = { url, body: JSON.parse(String(init.body)) }; return reply(200, {}); }
    return reply(200, [{ html_url: "https://github.com/iPAASJedi/MyHealthApp/pull/7", number: 7 }]);
  });
  assert.deepEqual(existing, { url: "https://github.com/iPAASJedi/MyHealthApp/pull/7", created: false, updated: true });
  assert.equal(patched?.url, "https://api.github.com/repos/iPAASJedi/MyHealthApp/pulls/7");
  assert.deepEqual(patched?.body, { title: "t", body: "b" }, "the existing pull request's description is brought up to date");
  await assert.rejects(gh(() => reply(403, { message: "Resource not accessible by personal access token" })), /needs this repository under "Repository access" and "Pull requests: Read and write"/);
});

test("output trimming after a pipe is allowed; reading other files with tail or head is not", () => {
  const policy = { stage: "review", cwd: "/repo", writeScope: [], bashAllow: ["npm test", "git diff", "git log"], protectedPaths: [], contentSensors: [] };
  assert.equal(evaluateToolCall("Bash", { command: "npm test | tail -40" }, policy).allow, true);
  assert.equal(evaluateToolCall("Bash", { command: "git log --oneline | head -n 20" }, policy).allow, true);
  assert.equal(evaluateToolCall("Bash", { command: "tail -40 /etc/passwd" }, policy).allow, false);
  assert.equal(evaluateToolCall("Bash", { command: "npm test | head ~/.ssh/id_rsa" }, policy).allow, false);
});

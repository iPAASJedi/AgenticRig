import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config/load.js";
import { AuditLog } from "../src/evidence/audit.js";
import { normalizeEvents, listRecordings, toolTarget } from "../src/ui/recordings.js";
import { exportPage, issueRows, laneFor, startConsole } from "../src/ui/server.js";
import { HARNESS_ROOT, tempRepo } from "./helpers.js";
import { JiraClient } from "../src/integrations/jira/client.js";

const lc = () => loadConfig(join(HARNESS_ROOT, "agenticrig.config.yaml"));

/** A repo with one recorded delivery run: state, audit log (hash-chained) and a spec. */
function repoWithRun(): string {
  const repo = tempRepo();
  const dir = join(repo, ".agenticrig", "runs", "DEMO-7");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "state.json"), JSON.stringify({
    runId: "DEMO-7-1", issueKey: "DEMO-7", requestedBy: "dev@example.com", status: "waiting-gate", tier: "high", tierReasons: ["rule 1 (phi) -> high"],
    baseRef: "main", branch: "agenticrig/DEMO-7", filePlan: ["src/a.ts"], criteria: [], questions: [], costUsd: 0.5,
    stages: { intake: { status: "passed", attempts: 1, costUsd: 0.5, summary: `Wrote the spec in ${repo}/specs/DEMO-7.md`, sensors: [{ name: "spec-present", ok: true, details: "" }] } },
    gates: { spec: { status: "pending" } }, startedAt: "2026-12-14T16:15:57.810Z", updatedAt: "2026-12-14T16:20:00.000Z",
  }));
  const audit = new AuditLog(join(dir, "audit.jsonl"));
  audit.write({ type: "run.start", runId: "DEMO-7-1", tier: "high", tierReasons: ["rule 1 (phi) -> high"], dryRun: false });
  audit.write({ type: "stage.attempt", runId: "DEMO-7-1", stage: "intake", attempt: 1 });
  audit.write({ type: "tool.pre", runId: "DEMO-7-1", stage: "intake", tool: "Write", input: { file_path: `${repo}/specs/DEMO-7.md`, content_chars: 900 }, allowed: true });
  audit.write({ type: "tool.post", runId: "DEMO-7-1", stage: "intake", tool: "Write", durationMs: 3 });
  audit.write({ type: "tool.pre", runId: "DEMO-7-1", stage: "intake", tool: "Bash", input: { command: "curl https://example.com" }, allowed: false, reason: `"curl" is not on this stage's command allow-list (in ${repo}).` });
  audit.write({ type: "stage.sensors", runId: "DEMO-7-1", stage: "intake", attempt: 1, results: [{ name: "spec-present", ok: true }, { name: "secrets", ok: true }] });
  audit.write({ type: "gate", runId: "DEMO-7-1", gate: "spec", status: "pending" });
  mkdirSync(join(repo, "specs"), { recursive: true });
  writeFileSync(join(repo, "specs", "DEMO-7.md"), "# DEMO-7 spec\n\nGiven a patient, when ... then ...\n");
  mkdirSync(join(repo, ".agenticrig", "issues"), { recursive: true });
  writeFileSync(join(repo, ".agenticrig", "issues", "DEMO-7.json"), JSON.stringify({ key: "DEMO-7", summary: "Match patients safely", description: "", issueType: "Story", status: "To Do", labels: ["phi"], components: [], url: "", parent: "DEMO-1" }));
  writeFileSync(join(repo, ".agenticrig", "issues", "DEMO-1.json"), JSON.stringify({ key: "DEMO-1", summary: "Patient intake", description: "", issueType: "Epic", status: "To Do", labels: [], components: [], url: "" }));
  return repo;
}

test("UI1: tool inputs are reduced to what they touched, never contents", () => {
  assert.equal(toolTarget("Write", { file_path: "src/a.ts", content: "SECRET BODY" }), "src/a.ts");
  assert.equal(toolTarget("Edit", { file_path: "src/a.ts", old_string: "x", new_string: "SECRET" }), "src/a.ts");
  assert.equal(toolTarget("Grep", { pattern: "AC\\d", path: "specs" }), "AC\\d in specs");
  assert.equal(toolTarget("Skill", { skill: "agenticrig-core:gherkin-criteria" }), "agenticrig-core:gherkin-criteria");
  const ev = normalizeEvents([JSON.stringify({ type: "tool.pre", seq: 1, at: "t", tool: "Write", input: { file_path: "/Users/someone/work/repo/src/a.ts", content: "SECRET" }, allowed: true })], "/elsewhere");
  assert.equal(ev[0].target, "~/work/repo/src/a.ts");
  assert.ok(!JSON.stringify(ev).includes("SECRET"));
});

test("UI2: a recorded run becomes a recording with events, stages, gates and documents", async () => {
  const repo = repoWithRun();
  const [r] = listRecordings(repo);
  assert.equal(r.id, "DEMO-7:delivery");
  assert.equal(r.source, "recorded");
  assert.equal(r.mode, "live", "mode from the run's first start record");
  assert.deepEqual(r.events.map((e) => e.k), ["start", "attempt", "tool", "deny", "sensors", "gate"]);
  assert.equal(r.events[2].target, "specs/DEMO-7.md", "paths are repo-relative");
  assert.ok(!r.events[3].reason!.includes(repo), "denial reasons carry no absolute repo path");
  assert.ok(r.events.every((e) => e.hash && e.hash.length === 12), "each event keeps its audit hash prefix");
  assert.equal(r.stages.intake.summary, "Wrote the spec in specs/DEMO-7.md");
  assert.match(r.docs.intake["specs/DEMO-7.md"], /DEMO-7 spec/);
  const rows = await issueRows({ repo, lc: await lc() }, [r]);
  const story = rows.find((x) => x.key === "DEMO-7")!;
  assert.equal(story.lane, "delivery");
  assert.deepEqual(story.recordings, ["DEMO-7:delivery"]);
  assert.equal(rows.find((x) => x.key === "DEMO-1")!.lane, "plan");
  assert.equal(story.parent, "DEMO-1", "stories keep their epic, so the console can group them");
  assert.equal(laneFor("Epic"), "plan");
});

test("UI3: the export is one page with the data embedded and no way to break out of its script tag", async () => {
  const repo = repoWithRun();
  const recs = listRecordings(repo);
  recs[0].stages.intake.summary = "</script><script>alert(1)</script>";
  const html = exportPage({ project: "DEMO", issues: await issueRows({ repo, lc: await lc() }, recs), recordings: recs });
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /<script id="agenticrig-data" type="application\/json">/);
  assert.ok(!html.includes("</script><script>alert(1)"), "embedded JSON escapes <");
  assert.ok(!html.includes("<!--AGENTICRIG:DATA-->"));
});

test("UI4: the console answers only on localhost, needs its token to act, and never serves files outside its API", async () => {
  const repo = repoWithRun();
  const calls: string[][] = [];
  // A stand-in for the CLI: records its arguments and prints one line.
  const fake = join(repo, "fake-cli.mjs");
  writeFileSync(fake, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(join(repo, "calls.log"))}, JSON.stringify(process.argv.slice(2)) + "\\n"); console.log("Result: waiting-gate");\n`);
  const c = await startConsole({ repo, harnessRoot: HARNESS_ROOT, lc: await lc(), port: 0, cli: [process.execPath, fake] });
  try {
    const base = `http://127.0.0.1:${c.port}`;
    const page = await (await fetch(base + "/")).text();
    assert.match(page, /id="agenticrig-console"/);
    assert.ok(page.includes(c.token), "the page carries its token");
    const { request } = await import("node:http");
    const badStatus = await new Promise<number>((res, rej) => {
      const r = request({ host: "127.0.0.1", port: c.port, path: "/api/info", headers: { host: "evil.example" } }, (x) => { x.resume(); res(x.statusCode ?? 0); });
      r.on("error", rej); r.end();
    });
    assert.equal(badStatus, 421, "other Host headers are refused (DNS rebinding)");
    const noToken = await fetch(base + "/api/start", { method: "POST", body: JSON.stringify({ key: "DEMO-7", lane: "delivery", dryRun: true }) });
    assert.equal(noToken.status, 403);
    const crossSite = await fetch(base + "/api/start", { method: "POST", headers: { "x-agenticrig-token": c.token, origin: "https://evil.example" }, body: "{}" });
    assert.equal(crossSite.status, 403);
    assert.equal((await fetch(base + "/../.env")).status, 404);
    assert.equal((await fetch(base + "/api/recording/..%2F..%2Fetc:plan")).status, 404);
    const recs = await (await fetch(base + "/api/recordings")).json();
    assert.equal(recs[0].id, "DEMO-7:delivery");
    const badKey = await fetch(base + "/api/start", { method: "POST", headers: { "x-agenticrig-token": c.token }, body: JSON.stringify({ key: "DEMO-7; rm -rf /", lane: "delivery" }) });
    assert.equal(badKey.status, 400);
    const start = await fetch(base + "/api/start", { method: "POST", headers: { "x-agenticrig-token": c.token }, body: JSON.stringify({ key: "DEMO-7", lane: "delivery", dryRun: true }) });
    assert.equal(start.status, 202);
    const noName = await fetch(base + "/api/approve", { method: "POST", headers: { "x-agenticrig-token": c.token }, body: JSON.stringify({ key: "DEMO-7", gate: "spec" }) });
    assert.equal(noName.status, 400, "approvals need a person's name");
    const approve = await fetch(base + "/api/approve", { method: "POST", headers: { "x-agenticrig-token": c.token }, body: JSON.stringify({ key: "DEMO-7", gate: "spec", by: "reviewer@example.com" }) });
    assert.equal(approve.status, 200);
    const badAnswer = await fetch(base + "/api/approve", { method: "POST", headers: { "x-agenticrig-token": c.token }, body: JSON.stringify({ key: "DEMO-7", gate: "spec", by: "reviewer@example.com", answers: [{ id: "--reject", answer: "x" }] }) });
    assert.equal(badAnswer.status, 400, "answer ids must be question ids: nothing else reaches the CLI");
    const withAnswers = await fetch(base + "/api/approve", { method: "POST", headers: { "x-agenticrig-token": c.token }, body: JSON.stringify({ key: "DEMO-7", gate: "spec", by: "reviewer@example.com", answers: [{ id: "Qabc123", answer: "Two reviewers" }, { id: "Qdef456", answer: "  " }] }) });
    assert.equal(withAnswers.status, 200);
    await new Promise((r) => setTimeout(r, 300));
    const over = await fetch(base + "/api/start", { method: "POST", headers: { "x-agenticrig-token": c.token }, body: JSON.stringify({ key: "DEMO-7", lane: "delivery", dryRun: false, startOver: true }) });
    assert.equal(over.status, 202);
    await new Promise((r) => setTimeout(r, 300));
    mkdirSync(join(repo, ".agenticrig", "runs", "DEMO-7", "gates"), { recursive: true });
    writeFileSync(join(repo, ".agenticrig", "runs", "DEMO-7", "gates", "spec.json"), JSON.stringify({ status: "pending", request: { issueKey: "DEMO-7", gate: "spec", tier: "high", summary: "s", evidence: [], questions: [{ id: "Qabc123", text: "Two reviewers?", source: "intake" }] } }));
    const live = await (await fetch(`${base}/api/live/DEMO-7?lane=delivery&since=2`)).json();
    assert.deepEqual(live.pendingGate.questions, [{ id: "Qabc123", text: "Two reviewers?", source: "intake" }], "the Decisions tab gets the gate's open questions");
    assert.equal(live.recording.events[0].seq, 3, "only events after `since`");
    assert.ok(live.job.lines.includes("Result: waiting-gate"));
    const { readFileSync } = await import("node:fs");
    for (const l of readFileSync(join(repo, "calls.log"), "utf8").trim().split("\n")) calls.push(JSON.parse(l));
  } finally {
    await c.close();
  }
  assert.deepEqual(calls[0], ["run", "DEMO-7", "--dry-run", "--repo", repo], "never --yes: gates still pause in a console dry run");
  assert.deepEqual(calls[1], ["approve", "DEMO-7", "spec", "--by", "reviewer@example.com", "--repo", repo]);
  assert.deepEqual(calls[2], ["approve", "DEMO-7", "spec", "--by", "reviewer@example.com", "--answer", "Qabc123=Two reviewers", "--repo", repo], "blank answers are left out");
  assert.deepEqual(calls[3], ["run", "DEMO-7", "--start-over", "--repo", repo], "a mode change goes through --start-over");
});

test("UI5: the console's backlog from Jira carries each story's parent epic", async () => {
  let body = "";
  const fetchImpl = (async (_u: string, init?: RequestInit) => {
    body = String(init?.body ?? "");
    return new Response(JSON.stringify({ issues: [
      { key: "MYHLTH-1", fields: { summary: "Patient intake", status: { name: "To Do" }, issuetype: { name: "Epic" }, labels: [] } },
      { key: "MYHLTH-6", fields: { summary: "Former family names", status: { name: "In Progress" }, issuetype: { name: "Story" }, labels: ["patient-safety"], parent: { key: "MYHLTH-1" } } },
      { key: "MYHLTH-4", fields: { summary: "Health endpoint", status: { name: "To Do" }, issuetype: { name: "Task" }, labels: ["chore"] } },
    ] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const jira = new JiraClient({ baseUrl: "https://example.atlassian.net", email: "e", apiToken: "t", fetchImpl });
  const rows = await issueRows({ repo: tempRepo(), lc: { ...(await lc()), config: { ...(await lc()).config, jira: { ...(await lc()).config.jira, projectKey: "MYHLTH" } } }, jira }, []);
  assert.match(body, /"parent"/, "asks Jira for the parent field");
  assert.deepEqual(rows.map((r) => [r.key, r.lane, r.parent ?? null]), [["MYHLTH-1", "plan", null], ["MYHLTH-4", "delivery", null], ["MYHLTH-6", "delivery", "MYHLTH-1"]]);
});

test("UI6: the console's Kill stops a process that does not stop by itself, shows the kill, and clearing it needs a name", async () => {
  const repo = repoWithRun();
  const fake = join(repo, "slow-cli.mjs");
  // "run" hangs (a stuck network call, say); "kill" writes the file as the real CLI does; "unkill" exits 0.
  writeFileSync(fake, `import { writeFileSync, mkdirSync } from "node:fs"; const [cmd, key] = process.argv.slice(2);
if (cmd === "run") setInterval(() => {}, 1000);
if (cmd === "kill") { mkdirSync(${JSON.stringify(join(repo, ".agenticrig", "runs"))} + "/" + key, { recursive: true }); writeFileSync(${JSON.stringify(join(repo, ".agenticrig", "runs"))} + "/" + key + "/KILL", "killed by ops@example.com at now\\n"); console.log("Kill switch set"); }
if (cmd === "unkill") console.log("cleared");\n`);
  const c = await startConsole({ repo, harnessRoot: HARNESS_ROOT, lc: await lc(), port: 0, cli: [process.execPath, fake], killGraceMs: 300 });
  try {
    const base = `http://127.0.0.1:${c.port}`;
    const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: { "x-agenticrig-token": c.token }, body: JSON.stringify(body) });
    assert.equal((await post("/api/start", { key: "DEMO-7", lane: "delivery", dryRun: true })).status, 202);
    assert.equal((await post("/api/kill", { key: "DEMO-7", by: "ops@example.com" })).status, 200);
    await new Promise((r) => setTimeout(r, 900));
    const live = await (await fetch(`${base}/api/live/DEMO-7?lane=delivery`)).json();
    assert.equal(live.job.running, false, "the stuck process was stopped after the grace period");
    assert.ok(live.job.lines.some((l: string) => /still running after the kill switch: process stopped/.test(l)));
    assert.match(live.killed, /killed by ops@example\.com/, "the page is told the item is killed");
    assert.equal((await post("/api/unkill", { key: "DEMO-7" })).status, 400, "clearing needs a person's name");
    assert.equal((await post("/api/unkill", { key: "DEMO-7", by: "ops@example.com" })).status, 200);
  } finally {
    await c.close();
  }
});

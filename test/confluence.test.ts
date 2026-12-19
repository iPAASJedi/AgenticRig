import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/load.js";
import { DryRunRunner } from "../src/agents/dryRun.js";
import { AutoApproveGate } from "../src/gates/gates.js";
import { AuditLog } from "../src/evidence/audit.js";
import { ConfluenceClient } from "../src/integrations/confluence/client.js";
import { ConfluencePublisher, pageBody } from "../src/integrations/confluence/publisher.js";
import { JiraClient } from "../src/integrations/jira/client.js";
import { markdownToAdf } from "../src/integrations/jira/adf.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runDir } from "../src/orchestrator/state.js";
import { DryRunPlanRunner } from "../src/planning/dryRun.js";
import { Planner } from "../src/planning/planner.js";
import { planDir } from "../src/planning/state.js";
import { SECRET_SENSOR } from "../src/sensors/patterns.js";
import { HARNESS_ROOT, tempRepo } from "./helpers.js";

const SITE = "https://example.atlassian.net";

function config() {
  const dir = mkdtempSync(join(tmpdir(), "conf-"));
  const cfg = readFileSync(`${HARNESS_ROOT}agenticrig.config.yaml`, "utf8").replace(/packs:\n(.|\n)*$/, "packs:\n  - packs/core\n  - packs/hls\n")
    + "\nconfluence:\n  enabled: true\n  spaceKey: MyHealthAp\n";
  writeFileSync(join(dir, "agenticrig.config.yaml"), cfg.replace(/baseUrl:\s*\S+/, `baseUrl: ${SITE}`));
  return loadConfig(join(dir, "agenticrig.config.yaml"));
}

/** A fake Atlassian site: just the Jira and Confluence endpoints the harness calls. */
function fakeSite() {
  const pages = new Map<string, { id: string; title: string; parentId: string; version: number; adf: any }>();
  const links = new Map<string, { issue: string; globalId: string; url: string; title: string }>();
  const created: string[] = [];
  const calls: string[] = [];
  let pageId = 9000, issueN = 10;
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
  const view = (p: { id: string; title: string; version: number }) => ({ id: p.id, title: p.title, version: { number: p.version }, _links: { webui: `/spaces/MyHealthAp/pages/${p.id}/${encodeURIComponent(p.title)}` } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname;
    calls.push(`${method} ${path}`);
    // Confluence v2
    if (path === "/wiki/api/v2/spaces") return json({ results: [{ id: "688132", key: url.searchParams.get("keys"), homepageId: "688304" }] });
    if (path === "/wiki/api/v2/pages" && method === "GET") return json({ results: [...pages.values()].filter((p) => p.title === url.searchParams.get("title")).map(view) });
    if (path === "/wiki/api/v2/pages" && method === "POST") {
      assert.equal(body.body.representation, "atlas_doc_format");
      const p = { id: String(pageId++), title: body.title, parentId: body.parentId, version: 1, adf: JSON.parse(body.body.value) };
      pages.set(p.id, p);
      return json(view(p));
    }
    const pm = path.match(/^\/wiki\/api\/v2\/pages\/(\d+)$/);
    if (pm) {
      const p = pages.get(pm[1]);
      if (!p) return json({}, 404);
      if (method === "PUT") {
        assert.equal(body.version.number, p.version + 1, "update sends the next version");
        Object.assign(p, { title: body.title, version: body.version.number, adf: JSON.parse(body.body.value) });
      }
      return json(view(p));
    }
    // Jira
    const rl = path.match(/^\/rest\/api\/3\/issue\/([^/]+)\/remotelink$/);
    if (rl && method === "POST") { links.set(`${rl[1]}|${body.globalId}`, { issue: rl[1], globalId: body.globalId, url: body.object.url, title: body.object.title }); return json({ id: 1 }, 201); }
    if (rl) { const l = links.get(`${rl[1]}|${url.searchParams.get("globalId")}`); return l ? json({ object: { url: l.url, title: l.title } }) : json({}, 404); }
    if (path === "/rest/api/3/search/jql") return json({ issues: [] });
    if (path === "/rest/api/3/issue" && method === "POST") { const key = `PLN-${issueN++}`; created.push(key); return json({ id: "1", key }, 201); }
    if (path === "/rest/api/3/issueLink" || path.endsWith("/comment")) return json({}, 201);
    const im = path.match(/^\/rest\/api\/3\/issue\/([^/]+)$/);
    if (im && method === "PUT") return new Response(null, { status: 204 });
    if (im) return json({ key: im[1], fields: { summary: "Let members choose how they are notified", description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Every notification goes by email today." }] }] }, issuetype: { name: "Epic" }, labels: [], components: [], status: { name: "To Do" } } });
    return json({ error: `unhandled ${method} ${path}` }, 500);
  }) as typeof fetch;
  return { pages, links, created, calls, fetchImpl,
    jira: new JiraClient({ baseUrl: SITE, email: "a@example.com", apiToken: "t", fetchImpl }),
    confluence: new ConfluenceClient({ baseUrl: SITE, email: "a@example.com", apiToken: "t", fetchImpl }) };
}

test("Markdown for pages: links, quotes, deep headings and rules become ADF", () => {
  const doc = markdownToAdf("> **Status:** proposed\n>\n> See [PLN-1](https://example.atlassian.net/browse/PLN-1)\n\n#### Detail\n\n---\n\ntext");
  assert.deepEqual(doc.content.map((n) => n.type), ["blockquote", "heading", "rule", "paragraph"]);
  const link = doc.content[0].content![1].content!.find((n) => n.marks?.[0]?.type === "link")!;
  assert.deepEqual(link.marks![0], { type: "link", attrs: { href: "https://example.atlassian.net/browse/PLN-1" } });
  assert.equal(doc.content[1].attrs?.level, 4);
  assert.equal(pageBody("# Title\n\n## A\ntext", 1), "### A\ntext");
});

test("plan lane: epic page under the space home, stories page under it, a page per story, all linked from Jira", async () => {
  const lc = await config();
  const site = fakeSite();
  const repo = tempRepo();
  const log: string[] = [];
  const p = await new Planner(lc, { runner: new DryRunPlanRunner(), gate: new AutoApproveGate(), jira: site.jira, confluence: site.confluence, repo, dryRun: false, log: (m) => log.push(m) }).plan("PLN-1");
  assert.equal(p.status, "published", p.reason);
  const byTitle = (t: string) => [...site.pages.values()].find((x) => x.title === t)!;
  const epic = byTitle("PLN-1: Let members choose how they are notified");
  const stories = byTitle("PLN-1: User stories");
  assert.equal(epic.parentId, "688304", "epic page goes under the space home page");
  assert.equal(stories.parentId, epic.id);
  assert.equal(site.created.length, 3);
  for (const [i, key] of site.created.entries()) {
    const page = [...site.pages.values()].find((x) => x.title.startsWith(`${key}: `))!;
    assert.equal(page.parentId, stories.id, `${key} page under the stories page`);
    assert.ok(site.links.has(`${key}|agenticrig:confluence:story:${key}`), `${key} has a web link to its page`);
    assert.match(site.links.get(`${key}|agenticrig:confluence:story:${key}`)!.url, new RegExp(`/wiki/spaces/MyHealthAp/pages/${page.id}/`));
    assert.equal(p.confluence?.storyPages?.[`S${i + 1}`]?.id, page.id);
  }
  assert.ok(site.links.has("PLN-1|agenticrig:confluence:epic:PLN-1") && site.links.has("PLN-1|agenticrig:confluence:stories:PLN-1"));
  const text = JSON.stringify(epic.adf);
  assert.match(text, /stories published to Jira/, "status line follows the plan to the end");
  assert.match(text, /"href":"https:\/\/example.atlassian.net\/browse\/PLN-1"/);
  assert.match(JSON.stringify(stories.adf), /PLN-10/, "stories page shows the Jira keys");
  assert.ok(epic.version > 1, "the epic page was updated, not duplicated, as gates passed");
  assert.equal([...site.pages.values()].filter((x) => x.title === epic.title).length, 1);
  assert.equal(AuditLog.verify(join(planDir(repo, "PLN-1"), "audit.jsonl")).ok, true);
  assert.match(readFileSync(join(planDir(repo, "PLN-1"), "audit.jsonl"), "utf8"), /"type":"confluence.published","runId":"[^"]+","kind":"story"/);
});

test("delivery reuses the story page planning made, and puts the design under it", async () => {
  const lc = await config();
  const site = fakeSite();
  const dir = mkdtempSync(join(tmpdir(), "conf-ev-"));
  const deps = { client: site.confluence, jira: site.jira, jiraBaseUrl: SITE, dryRun: false, sensors: [SECRET_SENSOR, ...lc.packs.flatMap((p) => p.patternSensors)], audit: new AuditLog(join(dir, "a.jsonl")), runId: "R1", evidenceDir: dir, log: () => {} };
  const plan = new ConfluencePublisher(lc.config.confluence, deps);
  const planned = await plan.publish({ kind: "story", issueKey: "PLN-12", title: "PLN-12: Set quiet hours", status: "Planned", source: "stories.md", markdown: "planned", linkTo: ["PLN-12"] });
  const run = new ConfluencePublisher(lc.config.confluence, { ...deps, runId: "R2" });
  const spec = await run.publish({ kind: "story", issueKey: "PLN-12", title: "PLN-12: Set quiet hours (renamed in Jira)", status: "Spec approved", source: "specs/PLN-12.md", markdown: "## Acceptance criteria\n\nAC1: ...", linkTo: ["PLN-12"] });
  assert.equal(spec!.id, planned!.id, "found through the Jira web link, even after a rename");
  assert.equal(spec!.version, 2);
  const design = await run.publish({ kind: "design", issueKey: "PLN-12", title: "PLN-12: Solution design", status: "Design proposed", source: "design.md", markdown: "## Approach", parentId: spec!.id, linkTo: ["PLN-12"] });
  assert.equal(site.pages.get(design!.id)!.parentId, spec!.id);
  assert.ok(site.links.has("PLN-12|agenticrig:confluence:design:PLN-12"));
});

test("pages are screened, and a Confluence failure never stops the run", async () => {
  const lc = await config();
  const site = fakeSite();
  const dir = mkdtempSync(join(tmpdir(), "conf-ev-"));
  const log: string[] = [];
  const deps = { client: site.confluence, jira: site.jira, jiraBaseUrl: SITE, dryRun: false, sensors: [SECRET_SENSOR, ...lc.packs.flatMap((p) => p.patternSensors)], audit: new AuditLog(join(dir, "a.jsonl")), runId: "R1", evidenceDir: dir, log: (m: string) => log.push(m) };
  const pub = new ConfluencePublisher(lc.config.confluence, deps);
  assert.equal(await pub.publish({ kind: "design", issueKey: "X-1", title: "X-1: Solution design", status: "s", source: "d.md", markdown: "Test patient SSN 123-45-6789", linkTo: ["X-1"] }), undefined);
  assert.equal(site.pages.size, 0);
  assert.match(log.join(), /not published: possible sensitive data \(hipaa-identifiers/);
  const broken = new ConfluencePublisher(lc.config.confluence, { ...deps, client: new ConfluenceClient({ baseUrl: SITE, email: "a", apiToken: "b", fetchImpl: (async () => new Response("down", { status: 503 })) as typeof fetch }) });
  assert.equal(await broken.publish({ kind: "design", issueKey: "X-1", title: "t", status: "s", source: "d.md", markdown: "ok", linkTo: ["X-1"] }), undefined);
  assert.match(readFileSync(join(dir, "a.jsonl"), "utf8"), /"type":"confluence.failed"/);
  assert.equal(new ConfluencePublisher(undefined, deps).enabled("epic"), false, "off unless configured");
});

test("delivery dry run previews the story and design pages, with status lines that follow the gates", async () => {
  const lc = await config();
  const repo = tempRepo();
  mkdirSync(join(repo, "docs/adr"), { recursive: true });
  const s = await new Orchestrator(lc, { runner: new DryRunRunner("PLN-20"), gate: new AutoApproveGate(), repo, dryRun: true, log: () => {} }).run("PLN-20");
  assert.equal(s.status, "done", s.reason);
  const preview = JSON.parse(readFileSync(join(runDir(repo, "PLN-20"), "confluence-preview.json"), "utf8")) as { kind: string; title: string; status: string; linkTo: string[] }[];
  assert.deepEqual(preview.map((e) => e.kind), ["story", "discovery", "design"]);
  assert.match(preview[0].status, /Specification approved at the spec gate by auto-approve/);
  assert.match(preview[1].status, /Discovery notes/);
  assert.match(preview[2].status, /no design gate applies at medium risk/);
  assert.deepEqual(preview[2].linkTo, ["PLN-20"]);
});

test("an approval shows in Jira and Confluence at once, and the next run continues past the gate", async () => {
  const { FileGate } = await import("../src/gates/gates.js");
  const lc = await config();
  const repo = tempRepo();
  const gate = () => new FileGate(runDir(repo, "PLN-30"));
  let s = await new Orchestrator(lc, { runner: new DryRunRunner("PLN-30"), gate: gate(), repo, dryRun: true, log: () => {} }).run("PLN-30");
  assert.equal(s.status, "waiting-gate");
  assert.match(s.reason!, /"spec"/);
  const site = fakeSite();
  FileGate.decide(runDir(repo, "PLN-30"), "spec", { status: "approved", by: "him.lead@example.com" });
  await new Orchestrator(lc, { runner: new DryRunRunner("PLN-30"), gate: gate(), jira: site.jira, confluence: site.confluence, repo, dryRun: false, log: () => {} })
    .recordDecision("PLN-30", "spec", { status: "approved", by: "him.lead@example.com", at: "2026-12-14T16:30:00Z" });
  assert.ok(site.calls.includes("POST /rest/api/3/issue/PLN-30/comment"), "Jira comment posted");
  const page = [...site.pages.values()].find((p) => p.title.startsWith("PLN-30: "))!;
  assert.match(JSON.stringify(page.adf), /Specification approved at the spec gate by him.lead@example.com on 2026-12-14/);
  assert.ok(site.links.has("PLN-30|agenticrig:confluence:story:PLN-30"));
  s = await new Orchestrator(lc, { runner: new DryRunRunner("PLN-30"), gate: gate(), repo, dryRun: true, log: () => {} }).run("PLN-30");
  assert.equal(s.stages.discovery?.status, "passed", "continued past the spec gate");
  assert.equal(s.gates.spec?.by, "him.lead@example.com");
  assert.equal(readFileSync(join(runDir(repo, "PLN-30"), "audit.jsonl"), "utf8").match(/"type":"gate","runId":"[^"]+","gate":"spec","status":"approved"/g)?.length, 1, "one approval entry");
});

test("discovery and every ADR get their own pages: discovery under the story, ADRs under the design, all linked from the story", async () => {
  const lc = await config();
  const repo = tempRepo();
  await new Orchestrator(lc, { runner: new DryRunRunner("PLN-40"), gate: new AutoApproveGate(), repo, dryRun: true, log: () => {} }).run("PLN-40");
  mkdirSync(join(repo, "docs/adr"), { recursive: true });
  writeFileSync(join(repo, "docs/adr/0001-three-outcome-matching-decision.md"), "# 1. Three-outcome matching decision\n\nStatus: Proposed\n\n## Context\nTwins were merged.\n\n## Decision\nMatch, review or create.\n");
  writeFileSync(join(repo, "docs/adr/0002-request-ids-and-phi-free-logging.md"), "# ADR 0002: Request ids and PHI-free logging\n\nStatus: Proposed\n\n## Decision\nLog request ids, never patient fields.\n");
  const designPath = join(repo, "docs/agenticrig/PLN-40/design.md");
  writeFileSync(designPath, readFileSync(designPath, "utf8") + "\nSee docs/adr/0001-three-outcome-matching-decision.md.\n");
  const site = fakeSite();
  const orch = () => new Orchestrator(lc, { runner: new DryRunRunner("PLN-40"), gate: new AutoApproveGate(), jira: site.jira, confluence: site.confluence, repo, dryRun: false, log: () => {} });
  const s = (await orch().publishAll("PLN-40"))!;
  const page = (prefix: string) => [...site.pages.values()].find((p) => p.title.startsWith(prefix))!;
  const story = page("PLN-40: Let members"), discovery = page("PLN-40: Discovery"), design = page("PLN-40: Solution design");
  const adr1 = page("ADR-0001: Three-outcome matching decision");
  const adr2 = page("ADR-0002: Request ids and PHI-free logging");
  assert.equal(discovery.parentId, story.id);
  assert.equal(design.parentId, story.id);
  assert.equal(adr1.parentId, design.id, "ADRs sit under the design");
  assert.equal(adr2.parentId, design.id, "ADRs written by the run are found even when the design does not name them");
  const designText = JSON.stringify(design.adf);
  assert.match(designText, new RegExp(`/pages/${adr1.id}/`), "design links to its ADR pages");
  assert.match(designText, new RegExp(`/pages/${adr2.id}/`));
  assert.doesNotMatch(designText, /Match, review or create/, "ADR text lives on the ADR page, not in the design");
  assert.match(JSON.stringify(adr1.adf), /Status in the file: Proposed/);
  for (const g of ["discovery:PLN-40", "adr:0001-three-outcome-matching-decision", "adr:0002-request-ids-and-phi-free-logging", "design:PLN-40", "story:PLN-40"]) assert.ok(site.links.has(`PLN-40|agenticrig:confluence:${g}`), g);
  assert.equal(Object.keys(s.confluence?.adrs ?? {}).length, 2);
  const count = site.pages.size, designVersion = design.version;
  await orch().publishAll("PLN-40");
  assert.equal(site.pages.size, count, "publishing again updates, never duplicates");
  assert.equal(design.version, designVersion + 1, "known ADR pages: the design is published once");
});

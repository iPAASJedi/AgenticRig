import { test } from "node:test";
import assert from "node:assert/strict";
import { JiraClient, JiraError, adfToText } from "../src/integrations/jira/client.js";

type Call = { url: string; init: RequestInit };
function fakeFetch(routes: Record<string, unknown>, calls: Call[], status = 200): typeof fetch {
  return (async (url: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    const key = `${init.method ?? "GET"} ${new URL(String(url)).pathname}`;
    const body = routes[key];
    if (status !== 200) return new Response("nope", { status });
    return new Response(body === undefined ? null : JSON.stringify(body), { status: body === undefined ? 204 : 200 });
  }) as typeof fetch;
}

const base = "https://agenticjedi1.atlassian.net";

test("getIssue maps fields and flattens ADF", async () => {
  const calls: Call[] = [];
  const jira = new JiraClient({ baseUrl: base, email: "a@b.c", apiToken: "t", fetchImpl: fakeFetch({
    "GET /rest/api/3/issue/ARIG-7": { key: "ARIG-7", fields: {
      summary: "Add export", issuetype: { name: "Story" }, status: { name: "To Do" }, labels: ["security"],
      components: [{ name: "api" }],
      description: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "First line" }] }, { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "point" }] }] }] }] },
    } },
  }, calls) });
  const w = await jira.getIssue("ARIG-7");
  assert.equal(w.summary, "Add export");
  assert.equal(w.description, "First line\n- point");
  assert.deepEqual(w.components, ["api"]);
  assert.equal(w.url, `${base}/browse/ARIG-7`);
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Basic " + Buffer.from("a@b.c:t").toString("base64"));
});

test("addComment sends an ADF document", async () => {
  const calls: Call[] = [];
  const jira = new JiraClient({ baseUrl: base, email: "a", apiToken: "t", fetchImpl: fakeFetch({}, calls) });
  await jira.addComment("ARIG-7", "line one\nline two");
  const body = JSON.parse(String(calls[0].init.body));
  assert.equal(body.body.type, "doc");
  assert.equal(body.body.version, 1);
  assert.equal(body.body.content.length, 2);
});

test("transition finds the id by name", async () => {
  const calls: Call[] = [];
  const jira = new JiraClient({ baseUrl: base, email: "a", apiToken: "t", fetchImpl: fakeFetch({
    "GET /rest/api/3/issue/ARIG-7/transitions": { transitions: [{ id: "21", name: "In Progress" }] },
  }, calls) });
  assert.equal(await jira.transition("ARIG-7", "in progress"), true);
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), { transition: { id: "21" } });
  assert.equal(await jira.transition("ARIG-7", "Done"), false);
});

test("HTTP errors surface as JiraError with status", async () => {
  const jira = new JiraClient({ baseUrl: base, email: "a", apiToken: "t", fetchImpl: fakeFetch({}, [], 401) });
  await assert.rejects(jira.myself(), (e: unknown) => e instanceof JiraError && e.status === 401);
});

test("adfToText handles empty input", () => assert.equal(adfToText(undefined), ""));

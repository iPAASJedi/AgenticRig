import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { JiraClient } from "./client.js";

/** Tool names agents can be granted. Read-only on purpose: the orchestrator, not agents, writes to Jira. */
export const JIRA_READ_TOOLS = ["mcp__jira__get_issue", "mcp__jira__search_issues"];

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

/** In-process MCP server that lets stage agents read Jira context (linked issues, history). */
export function jiraMcpServer(client: JiraClient) {
  return createSdkMcpServer({
    name: "jira",
    version: "0.1.0",
    tools: [
      tool("get_issue", "Read a Jira issue: summary, description, type, status, labels, components.", { key: z.string().describe("Issue key, e.g. ABC-123") },
        async ({ key }) => text(JSON.stringify(await client.getIssue(key), null, 2))),
      tool("search_issues", "Search Jira with JQL (read-only). Returns key, summary and status.",
        { jql: z.string(), maxResults: z.number().int().min(1).max(50).default(10) },
        async ({ jql, maxResults }) => text(JSON.stringify(await client.searchIssues(jql, maxResults), null, 2))),
    ],
  });
}

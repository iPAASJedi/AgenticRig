/** Minimal Jira Cloud REST v3 client. Credentials come from the environment, never from config files. */

export interface WorkItem {
  key: string;
  summary: string;
  description: string;
  issueType: string;
  status: string;
  priority?: string;
  labels: string[];
  components: string[];
  url: string;
  /** When the issue was created (ISO). */
  created?: string;
  /** People's comments, oldest first. Comments the harness wrote are left out. Present only when read. */
  comments?: JiraComment[];
}

export interface JiraComment {
  id: string;
  author: string;
  created: string;
  text: string;
}

/** Every comment the harness writes starts with this marker, so it is never read back as human input. */
export const HARNESS_MARKER = "[AgenticRig]";

/** True for comments the harness wrote: they start with the marker (bold or not), or carry the epic-enhancement footer. */
export function isHarnessComment(text: string): boolean {
  const first = (text.split("\n").find((l) => l.trim()) ?? "").replace(/^[\s*_]+/, "");
  return first.startsWith(HARNESS_MARKER) || /_?(Enhanced|Planned) by AgenticRig (for|from) /.test(text);
}

/** People's comments: harness comments removed, the most recent `max` kept, oldest first, each capped in length. */
export function humanComments(all: JiraComment[], max: number, maxChars = 4000): JiraComment[] {
  return all
    .filter((c) => c.text.trim() && !isHarnessComment(c.text))
    .sort((a, b) => a.created.localeCompare(b.created))
    .slice(-max)
    .map((c) => (c.text.length > maxChars ? { ...c, text: c.text.slice(0, maxChars) + "\n[comment shortened]" } : c));
}

/** Comments as plain text for a prompt fence. */
export function commentsText(comments: JiraComment[]): string {
  return comments.map((c) => `--- Comment ${c.id} by ${c.author}, ${c.created.slice(0, 16).replace("T", " ")} ---\n${c.text.trim()}`).join("\n\n");
}

export interface JiraOptions {
  baseUrl: string;
  email: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
}

export type Adf = { type: string; text?: string; content?: Adf[]; attrs?: Record<string, unknown> };

/** Flatten Atlassian Document Format to plain text, keeping paragraph and list structure. */
export function adfToText(node: Adf | null | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return "\n";
  const inner = (node.content ?? []).map(adfToText);
  switch (node.type) {
    case "paragraph":
    case "heading":
      return inner.join("") + "\n";
    case "listItem":
      return "- " + inner.join("").trim() + "\n";
    case "codeBlock":
      return "```\n" + inner.join("") + "\n```\n";
    case "tableRow":
      return "| " + inner.map((c) => c.trim().replace(/\n+/g, " ")).join(" | ") + " |\n";
    case "tableCell":
    case "tableHeader":
      return inner.join("");
    case "rule":
      return "---\n";
    case "mention":
      return String(node.attrs?.text ?? "");
    case "inlineCard":
      return String(node.attrs?.url ?? "");
    default:
      return inner.join("");
  }
}

/** Plain text to ADF: one paragraph per line, so multi-line evidence stays readable in Jira. */
export function textToAdf(text: string): Adf & { version: 1 } {
  const content: Adf[] = text
    .split("\n")
    .map((l) => (l.trim() ? { type: "paragraph", content: [{ type: "text", text: l }] } : { type: "paragraph", content: [] }));
  return { type: "doc", version: 1, content };
}

export class JiraError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export class JiraClient {
  private readonly base: string;
  private readonly auth: string;
  private readonly f: typeof fetch;

  constructor(opts: JiraOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, "");
    this.auth = "Basic " + Buffer.from(`${opts.email}:${opts.apiToken}`).toString("base64");
    this.f = opts.fetchImpl ?? fetch;
  }

  /** Build a client from JIRA_BASE_URL (or the given default), JIRA_EMAIL and JIRA_API_TOKEN. */
  static fromEnv(defaultBaseUrl: string, env: NodeJS.ProcessEnv = process.env): JiraClient {
    const email = env.JIRA_EMAIL, apiToken = env.JIRA_API_TOKEN;
    if (!email || !apiToken) throw new Error("Set JIRA_EMAIL and JIRA_API_TOKEN (see .env.example).");
    return new JiraClient({ baseUrl: env.JIRA_BASE_URL || defaultBaseUrl, email, apiToken });
  }

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.f(`${this.base}${path}`, {
      method,
      headers: { Authorization: this.auth, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new JiraError(`Jira ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`, res.status);
    }
    // Some calls succeed with no body (204, and 201 from "create issue link"): nothing to parse.
    const text = await res.text();
    return (text.trim() ? JSON.parse(text) : undefined) as T;
  }

  /** Connection check: who the API token belongs to. */
  async myself(): Promise<{ accountId: string; displayName: string; emailAddress?: string }> {
    return this.req("GET", "/rest/api/3/myself");
  }

  async getIssue(key: string): Promise<WorkItem> {
    const fields = "summary,description,issuetype,labels,components,priority,status,created";
    const r = await this.req<{ key: string; fields: Record<string, any> }>("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=${fields}`);
    const f = r.fields;
    return {
      key: r.key,
      summary: f.summary ?? "",
      description: adfToText(f.description).trim(),
      issueType: f.issuetype?.name ?? "Task",
      status: f.status?.name ?? "",
      priority: f.priority?.name,
      labels: f.labels ?? [],
      components: (f.components ?? []).map((c: { name: string }) => c.name),
      url: `${this.base}/browse/${r.key}`,
      created: f.created,
    };
  }

  async searchIssues(jql: string, maxResults = 20): Promise<{ key: string; summary: string; status: string }[]> {
    const r = await this.req<{ issues: { key: string; fields: Record<string, any> }[] }>("POST", "/rest/api/3/search/jql", {
      jql, maxResults, fields: ["summary", "status"],
    });
    return r.issues.map((i) => ({ key: i.key, summary: i.fields.summary ?? "", status: i.fields.status?.name ?? "" }));
  }

  /** Issues for the web console's picker: type, labels and parent, no descriptions. */
  async listIssues(jql: string, maxResults = 100): Promise<{ key: string; summary: string; status: string; issueType: string; labels: string[]; components: string[]; parent?: string }[]> {
    const r = await this.req<{ issues: { key: string; fields: Record<string, any> }[] }>("POST", "/rest/api/3/search/jql", {
      jql, maxResults, fields: ["summary", "status", "issuetype", "labels", "components", "parent"],
    });
    return r.issues.map((i) => ({
      key: i.key, summary: i.fields.summary ?? "", status: i.fields.status?.name ?? "", issueType: i.fields.issuetype?.name ?? "Task",
      labels: i.fields.labels ?? [], components: (i.fields.components ?? []).map((c: { name: string }) => c.name), parent: i.fields.parent?.key,
    }));
  }

  /** Comments on the issue, newest first from Jira, returned oldest first as plain text. */
  async getComments(key: string, maxResults = 100): Promise<JiraComment[]> {
    const r = await this.req<{ comments: { id: string; created: string; author?: { displayName?: string }; body?: Adf }[] }>(
      "GET", `/rest/api/3/issue/${encodeURIComponent(key)}/comment?orderBy=-created&maxResults=${maxResults}`);
    return (r.comments ?? [])
      .map((c) => ({ id: c.id, author: c.author?.displayName ?? "unknown", created: c.created, text: adfToText(c.body).trim() }))
      .sort((a, b) => a.created.localeCompare(b.created));
  }

  /** Issues matching the JQL with when they were created and resolved (for incident metrics). */
  async searchIssueDates(jql: string, maxResults = 100): Promise<{ key: string; created: string; resolved?: string }[]> {
    const r = await this.req<{ issues: { key: string; fields: Record<string, any> }[] }>("POST", "/rest/api/3/search/jql", {
      jql, maxResults, fields: ["created", "resolutiondate"],
    });
    return r.issues.map((i) => ({ key: i.key, created: i.fields.created, resolved: i.fields.resolutiondate ?? undefined }));
  }

  /** The raw ADF description, so an update can keep the original content exactly. */
  async getDescriptionAdf(key: string): Promise<Adf | null> {
    const r = await this.req<{ fields: { description?: Adf | null } }>("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=description`);
    return r.fields.description ?? null;
  }

  /** Issues whose parent is the given epic. */
  async children(epicKey: string, maxResults = 50): Promise<{ key: string; summary: string; status: string }[]> {
    const safeKey = epicKey.replace(/["\\]/g, "");
    return this.searchIssues(`parent = "${safeKey}" ORDER BY created ASC`, maxResults);
  }

  async createIssue(fields: Record<string, unknown>): Promise<{ id: string; key: string }> {
    return this.req("POST", "/rest/api/3/issue", { fields });
  }

  async updateIssue(key: string, fields: Record<string, unknown>, update?: Record<string, unknown>): Promise<void> {
    await this.req("PUT", `/rest/api/3/issue/${encodeURIComponent(key)}`, { fields, ...(update ? { update } : {}) });
  }

  /** "outward blocks inward" for the Blocks type: the dependency is outward, the waiting story inward. */
  async linkIssues(type: string, outwardKey: string, inwardKey: string): Promise<void> {
    await this.req("POST", "/rest/api/3/issueLink", { type: { name: type }, outwardIssue: { key: outwardKey }, inwardIssue: { key: inwardKey } });
  }

  /**
   * Create or update a web link on an issue. The globalId makes it idempotent: posting the same
   * globalId again updates the link instead of adding a second one.
   */
  async upsertRemoteLink(key: string, link: { globalId: string; url: string; title: string; summary?: string; relationship?: string }): Promise<void> {
    await this.req("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/remotelink`, {
      globalId: link.globalId,
      relationship: link.relationship ?? "Wiki Page",
      object: { url: link.url, title: link.title, ...(link.summary ? { summary: link.summary } : {}), icon: { url16x16: `${this.base}/wiki/favicon.ico`, title: "Confluence" } },
    });
  }

  /** The web link with this globalId, or null. */
  async getRemoteLink(key: string, globalId: string): Promise<{ url: string; title: string } | null> {
    try {
      const r = await this.req<{ object?: { url: string; title: string } } | { object?: { url: string; title: string } }[]>("GET", `/rest/api/3/issue/${encodeURIComponent(key)}/remotelink?globalId=${encodeURIComponent(globalId)}`);
      const one = Array.isArray(r) ? r[0] : r;
      return one?.object ? { url: one.object.url, title: one.object.title } : null;
    } catch (e) {
      if (e instanceof JiraError && e.status === 404) return null;
      throw e;
    }
  }

  async addComment(key: string, text: string | (Adf & { version: 1 })): Promise<void> {
    await this.req("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body: typeof text === "string" ? textToAdf(text) : text });
  }

  /** Move the issue by transition name. Returns false when no transition has that name. */
  async transition(key: string, name: string): Promise<boolean> {
    const r = await this.req<{ transitions: { id: string; name: string }[] }>("GET", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`);
    const t = r.transitions.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!t) return false;
    await this.req("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: t.id } });
    return true;
  }
}

/** Minimal Confluence Cloud REST v2 client for pages. Credentials come from the environment. */

export interface PageRef {
  id: string;
  title: string;
  url: string;
  version: number;
}

export interface ConfluenceOptions {
  baseUrl: string;
  email: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
}

export class ConfluenceError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

type Adf = { type: string; content?: unknown[] };
type RawPage = { id: string; title: string; version?: { number: number }; _links?: { webui?: string } };

export class ConfluenceClient {
  readonly base: string;
  private readonly auth: string;
  private readonly f: typeof fetch;

  constructor(opts: ConfluenceOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, "").replace(/\/wiki$/, "");
    this.auth = "Basic " + Buffer.from(`${opts.email}:${opts.apiToken}`).toString("base64");
    this.f = opts.fetchImpl ?? fetch;
  }

  /** Same Atlassian account as Jira unless CONFLUENCE_* variables are set. */
  static fromEnv(defaultBaseUrl: string, env: NodeJS.ProcessEnv = process.env): ConfluenceClient {
    const email = env.CONFLUENCE_EMAIL || env.JIRA_EMAIL, apiToken = env.CONFLUENCE_API_TOKEN || env.JIRA_API_TOKEN;
    if (!email || !apiToken) throw new Error("Set JIRA_EMAIL and JIRA_API_TOKEN (or CONFLUENCE_EMAIL and CONFLUENCE_API_TOKEN) to publish to Confluence.");
    return new ConfluenceClient({ baseUrl: env.CONFLUENCE_BASE_URL || env.JIRA_BASE_URL || defaultBaseUrl, email, apiToken });
  }

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.f(`${this.base}/wiki/api/v2${path}`, {
      method,
      headers: { Authorization: this.auth, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new ConfluenceError(`Confluence ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`, res.status);
    }
    // Some calls succeed with no body (204, and 201 from "create issue link"): nothing to parse.
    const text = await res.text();
    return (text.trim() ? JSON.parse(text) : undefined) as T;
  }

  private ref(p: RawPage): PageRef {
    return { id: String(p.id), title: p.title, version: p.version?.number ?? 1, url: p._links?.webui ? `${this.base}/wiki${p._links.webui}` : `${this.base}/wiki/pages/viewpage.action?pageId=${p.id}` };
  }

  async space(key: string): Promise<{ id: string; key: string; homepageId: string }> {
    const r = await this.req<{ results: { id: string; key: string; homepageId: string }[] }>("GET", `/spaces?keys=${encodeURIComponent(key)}`);
    if (!r.results?.length) throw new ConfluenceError(`Confluence space "${key}" not found or not visible to this account.`, 404);
    const s = r.results[0];
    return { id: String(s.id), key: s.key, homepageId: String(s.homepageId) };
  }

  async getPage(id: string): Promise<PageRef | null> {
    try {
      return this.ref(await this.req<RawPage>("GET", `/pages/${encodeURIComponent(id)}`));
    } catch (e) {
      if (e instanceof ConfluenceError && e.status === 404) return null;
      throw e;
    }
  }

  /** Titles are unique within a space, so the title finds a page the harness made before. */
  async findPage(spaceId: string, title: string): Promise<PageRef | null> {
    const r = await this.req<{ results: RawPage[] }>("GET", `/pages?space-id=${encodeURIComponent(spaceId)}&title=${encodeURIComponent(title)}&status=current&limit=1`);
    return r.results?.length ? this.ref(r.results[0]) : null;
  }

  async createPage(p: { spaceId: string; parentId: string; title: string; adf: Adf }): Promise<PageRef> {
    return this.ref(await this.req<RawPage>("POST", "/pages", {
      spaceId: p.spaceId, status: "current", title: p.title, parentId: p.parentId,
      body: { representation: "atlas_doc_format", value: JSON.stringify(p.adf) },
    }));
  }

  async updatePage(id: string, p: { title: string; adf: Adf; message: string }): Promise<PageRef> {
    const current = await this.getPage(id);
    if (!current) throw new ConfluenceError(`Confluence page ${id} not found.`, 404);
    return this.ref(await this.req<RawPage>("PUT", `/pages/${encodeURIComponent(id)}`, {
      id, status: "current", title: p.title,
      body: { representation: "atlas_doc_format", value: JSON.stringify(p.adf) },
      version: { number: current.version + 1, message: p.message },
    }));
  }
}

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConfluenceConfig } from "../../config/schema.js";
import type { PatternSensor } from "../../config/load.js";
import type { AuditLog } from "../../evidence/audit.js";
import { screenInput } from "../../guards/untrusted.js";
import { markdownToAdf } from "../jira/adf.js";
import type { JiraClient } from "../jira/client.js";
import type { ConfluenceClient, PageRef } from "./client.js";

export type DocKind = "epic" | "stories" | "story" | "discovery" | "design" | "adr" | "report";

export interface PublishRequest {
  kind: DocKind;
  /** The issue the page belongs to: the epic for epic and stories pages, the story for story and design pages. */
  issueKey: string;
  title: string;
  markdown: string;
  /** One line on where the page stands: proposed, awaiting a gate, approved by whom. */
  status: string;
  /** Where the content comes from, e.g. docs/agenticrig/X-1/design.md. */
  source: string;
  /** Explicit parent page; otherwise config parentPageId, otherwise the space home page. */
  parentId?: string;
  /** Jira issues that get a web link to the page. */
  linkTo: string[];
  /** Page id from an earlier publish, if known. */
  known?: PageRef;
  /** For kinds with several pages per issue (ADRs): what makes this page unique, e.g. the ADR file name. Defaults to issueKey. */
  registryId?: string;
}

export interface PublisherDeps {
  client?: ConfluenceClient;
  jira?: JiraClient;
  jiraBaseUrl: string;
  dryRun: boolean;
  /** Input sensors: pages are screened like anything else leaving the harness. */
  sensors: PatternSensor[];
  audit: AuditLog;
  runId: string;
  /** Where the dry-run preview is written. */
  evidenceDir: string;
  log: (m: string) => void;
}

const LABEL: Record<DocKind, string> = { epic: "Epic", stories: "User stories", story: "Story", discovery: "Discovery", design: "Solution design", adr: "Architecture decision", report: "Delivery report" };

/** Drop the document's own H1 (the page has a title) and optionally push headings down. */
export function pageBody(md: string, demote = 0): string {
  const body = md.replace(/^\s*# [^\n]*\n+/, "");
  return demote ? body.replace(/^(#{1,6}) /gm, (_m, h: string) => `${"#".repeat(Math.min(6, h.length + demote))} `) : body;
}

/**
 * Keeps Confluence in step with the pipeline. Only the harness writes pages, after the stage that
 * produced the content passed its checks; agents have no Confluence access. Each page is linked to
 * its Jira issue with an idempotent web link, which is also how the page is found again.
 * Publishing never blocks a run: a failure is logged and audited, and the next publish retries.
 */
export class ConfluencePublisher {
  private space?: { id: string; homepageId: string };

  constructor(private readonly cfg: ConfluenceConfig | undefined, private readonly d: PublisherDeps) {}

  static globalId(kind: DocKind, key: string): string {
    return `agenticrig:confluence:${kind}:${key}`;
  }

  enabled(kind: DocKind): boolean {
    return !!this.cfg?.enabled && this.cfg.pages[kind];
  }

  private header(r: PublishRequest): string {
    const jira = `[${r.issueKey}](${this.d.jiraBaseUrl.replace(/\/+$/, "")}/browse/${r.issueKey})`;
    return [
      `> **Status:** ${r.status}`,
      ">",
      `> **Jira:** ${jira} | **Source:** \`${r.source}\` | **Updated by AgenticRig** run ${this.d.runId}, ${new Date().toISOString().slice(0, 10)}`,
      ">",
      "> This page is generated from the pipeline's approved artifacts. Edits made here are replaced on the next update: change the source through the pipeline instead.",
      "",
    ].join("\n");
  }

  private preview(entry: Record<string, unknown>): void {
    mkdirSync(this.d.evidenceDir, { recursive: true });
    const p = join(this.d.evidenceDir, "confluence-preview.json");
    const all = existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>[]) : [];
    const i = all.findIndex((e) => e.kind === entry.kind && e.issueKey === entry.issueKey && e.registryId === entry.registryId);
    if (i >= 0) all[i] = entry; else all.push(entry);
    writeFileSync(p, JSON.stringify(all, null, 2));
  }

  /** The page this kind of document has for this issue, from the issue's web link. */
  private async findKnown(kind: DocKind, key: string, registryId = key): Promise<string | undefined> {
    const link = await this.d.jira?.getRemoteLink(key, ConfluencePublisher.globalId(kind, registryId)).catch(() => null);
    return link?.url.match(/\/pages\/(\d+)/)?.[1];
  }

  async publish(r: PublishRequest): Promise<PageRef | undefined> {
    if (!this.enabled(r.kind)) return undefined;
    const markdown = `${this.header(r)}\n${r.markdown}`;
    const hits = screenInput(markdown, this.d.sensors);
    if (hits.length) {
      const what = [...new Set(hits.map((h) => `${h.sensor} line ${h.line}`))].join(", ");
      this.d.audit.write({ type: "confluence.blocked", runId: this.d.runId, kind: r.kind, issue: r.issueKey, hits: hits.map((h) => ({ sensor: h.sensor, line: h.line })) });
      this.d.log(`  Confluence: ${LABEL[r.kind]} page not published: possible sensitive data (${what}).`);
      return undefined;
    }
    if (this.d.dryRun || !this.d.client) {
      this.preview({ kind: r.kind, issueKey: r.issueKey, registryId: r.registryId, title: r.title, status: r.status, parent: r.parentId ?? this.cfg!.parentPageId ?? "space home", linkTo: r.linkTo, chars: markdown.length, at: new Date().toISOString() });
      this.d.audit.write({ type: "confluence.previewed", runId: this.d.runId, kind: r.kind, issue: r.issueKey, title: r.title });
      return undefined;
    }
    try {
      this.space ??= await this.d.client.space(this.cfg!.spaceKey);
      const adf = markdownToAdf(markdown);
      const message = `AgenticRig ${this.d.runId}: ${r.status}`.slice(0, 250);
      const knownId = r.known?.id ?? (await this.findKnown(r.kind, r.issueKey, r.registryId));
      const existing = (knownId ? await this.d.client.getPage(knownId) : null) ?? (await this.d.client.findPage(this.space.id, r.title));
      const page = existing
        ? await this.d.client.updatePage(existing.id, { title: r.title, adf, message })
        : await this.d.client.createPage({ spaceId: this.space.id, parentId: r.parentId ?? this.cfg!.parentPageId ?? this.space.homepageId, title: r.title, adf });
      for (const key of r.linkTo) {
        await this.d.jira?.upsertRemoteLink(key, {
          globalId: ConfluencePublisher.globalId(r.kind, r.registryId ?? r.issueKey), url: page.url,
          title: `${LABEL[r.kind]}: ${r.title}`, summary: r.status,
        });
      }
      this.d.audit.write({ type: "confluence.published", runId: this.d.runId, kind: r.kind, issue: r.issueKey, pageId: page.id, version: page.version, url: page.url, linkedTo: r.linkTo });
      this.d.log(`  Confluence: ${LABEL[r.kind]} page ${existing ? "updated" : "created"}: ${page.url}`);
      return page;
    } catch (e) {
      this.d.audit.write({ type: "confluence.failed", runId: this.d.runId, kind: r.kind, issue: r.issueKey, error: String(e).slice(0, 300) });
      this.d.log(`  Confluence: ${LABEL[r.kind]} page not published (${e instanceof Error ? e.message : e}). The run continues; the next update retries.`);
      return undefined;
    }
  }
}

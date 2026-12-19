import { git } from "../../util/exec.js";

/**
 * Git and GitHub operations owned by the orchestrator. Agents never push or open PRs
 * themselves: `git push` is on the always-denied list in the PreToolUse guard.
 */
/** owner/repo from a GitHub or GitHub Enterprise remote URL (https or ssh), or null for anything else. */
export function parseGitHubRemote(url: string, webBaseUrl = "https://github.com"): { owner: string; repo: string } | null {
  const host = new URL(webBaseUrl).host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = url.trim().match(new RegExp(`${host}[:/]([^/\\s]+)\\/([^/\\s]+?)(?:\\.git)?\\/?$`, "i"));
  return m ? { owner: m[1], repo: m[2] } : null;
}

/**
 * Where pull requests go: the GitHub repository the branch is pushed to (the target repo's origin).
 * Config and GITHUB_REPOSITORY are used only when there is no GitHub origin; a mismatch is reported.
 */
export function pullRequestTarget(repoDir: string, config: { owner: string; repo: string; webBaseUrl?: string }, env: NodeJS.ProcessEnv = process.env): { owner: string; repo: string; source: string; warnings: string[] } {
  let origin: { owner: string; repo: string } | null = null;
  try { origin = parseGitHubRemote(git(["remote", "get-url", "origin"], repoDir), config.webBaseUrl ?? "https://github.com"); } catch { /* no origin */ }
  const fromEnv = env.GITHUB_REPOSITORY?.includes("/") ? { owner: env.GITHUB_REPOSITORY.split("/")[0], repo: env.GITHUB_REPOSITORY.split("/")[1] } : null;
  const same = (a: { owner: string; repo: string } | null, b: { owner: string; repo: string } | null) => !!a && !!b && a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
  const target = origin ?? fromEnv ?? config;
  const source = origin ? "origin remote" : fromEnv ? "GITHUB_REPOSITORY" : "config";
  const warnings: string[] = [];
  if (fromEnv && !same(fromEnv, target)) warnings.push(`GITHUB_REPOSITORY is ${fromEnv.owner}/${fromEnv.repo} but this repository's origin is ${target.owner}/${target.repo}; using origin. Remove GITHUB_REPOSITORY from .env unless you run in GitHub Actions.`);
  if (!same(config, target)) warnings.push(`github.owner/repo in the config is ${config.owner}/${config.repo} but pull requests go to ${target.owner}/${target.repo} (${source}).`);
  return { ...target, source, warnings };
}

export class GitHubRepo {
  private readonly apiBase: string;
  private readonly webBase: string;

  constructor(
    readonly owner: string,
    readonly repo: string,
    private readonly token: string | undefined = process.env.GITHUB_TOKEN,
    private readonly f: typeof fetch = fetch,
    opts: { apiBaseUrl?: string; webBaseUrl?: string } = {},
  ) {
    this.apiBase = (opts.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.webBase = (opts.webBaseUrl ?? "https://github.com").replace(/\/+$/, "");
  }

  /** Create (or switch to) the run branch from the current HEAD. */
  static prepareBranch(cwd: string, branch: string): void {
    const exists = git(["branch", "--list", branch], cwd) !== "";
    git(exists ? ["checkout", branch] : ["checkout", "-b", branch], cwd);
  }

  /** Stage everything except harness run state and commit. Returns the new SHA, or null when nothing changed. */
  static commitAll(cwd: string, message: string): string | null {
    git(["add", "-A"], cwd);
    // Harness evidence never goes into the change, whether or not the repository ignores it.
    git(["rm", "-r", "--cached", "--ignore-unmatch", "-q", "--", ".agenticrig"], cwd);
    if (git(["diff", "--cached", "--name-only"], cwd) === "") return null;
    git(["-c", "user.name=AgenticRig", "-c", "user.email=agenticrig@users.noreply.github.com", "commit", "-m", message], cwd);
    return git(["rev-parse", "HEAD"], cwd);
  }

  /** Push with the developer's own git credentials. */
  static push(cwd: string, branch: string, remote = "origin"): void {
    git(["push", "-u", remote, branch], cwd);
  }

  compareUrl(base: string, head: string): string {
    return `${this.webBase}/${this.owner}/${this.repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?expand=1`;
  }

  /** Whether a pull request (by its URL) has merged. Undefined without a token or for a URL on another repository. */
  async pullRequestMerged(url: string): Promise<boolean | undefined> {
    const host = new URL(this.webBase).host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = url.match(new RegExp(`${host}\\/([^/]+)\\/([^/]+)\\/pull\\/(\\d+)`, "i"));
    if (!this.token || !m) return undefined;
    const res = await this.f(`${this.apiBase}/repos/${m[1]}/${m[2]}/pulls/${m[3]}`, {
      headers: { Authorization: `Bearer ${this.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return undefined;
    return !!((await res.json()) as { merged_at?: string | null }).merged_at;
  }

  /**
   * Open a pull request with GITHUB_TOKEN. Without a token, returns the compare URL so a
   * person can open it; the merge gate is always a human reviewing that PR.
   */
  async openPullRequest(p: { head: string; base: string; title: string; body: string; draft: boolean }): Promise<{ url: string; created: boolean; updated?: boolean }> {
    if (!this.token) return { url: this.compareUrl(p.base, p.head), created: false };
    const res = await this.f(`${this.apiBase}/repos/${this.owner}/${this.repo}/pulls`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(p),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      // Retrying after a failure part-way: the pull request may already be open.
      if (res.status === 422 && /already exists/i.test(text)) {
        const list = await this.f(`${this.apiBase}/repos/${this.owner}/${this.repo}/pulls?state=open&head=${encodeURIComponent(`${this.owner}:${p.head}`)}`, {
          headers: { Authorization: `Bearer ${this.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
          signal: AbortSignal.timeout(30_000),
        });
        const open = list.ok ? ((await list.json()) as { html_url: string; number: number }[]) : [];
        if (open.length) {
          // Keep the existing pull request's description in step with the run (coverage, review, links).
          const upd = await this.f(`${this.apiBase}/repos/${this.owner}/${this.repo}/pulls/${open[0].number}`, {
            method: "PATCH",
            headers: { Authorization: `Bearer ${this.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" },
            body: JSON.stringify({ title: p.title, body: p.body }),
            signal: AbortSignal.timeout(30_000),
          }).catch(() => null);
          return { url: open[0].html_url, created: false, updated: !!upd?.ok };
        }
      }
      const needs = res.headers.get("x-accepted-github-permissions");
      const scopes = res.headers.get("x-oauth-scopes");
      const kind = scopes !== null ? ` This is a classic token with scopes: ${scopes || "(none)"}.` : " This looks like a fine-grained token.";
      const hint = res.status === 403 || res.status === 404
        ? ` GITHUB_TOKEN cannot open pull requests on ${this.owner}/${this.repo}. A fine-grained token needs this repository under "Repository access" and "Pull requests: Read and write"; a classic token needs the "repo" scope.`
          + `${needs ? ` GitHub says this request needs: ${needs}.` : ""}${kind}`
        : "";
      throw new Error(`GitHub PR creation failed: ${res.status} ${text.trim().replace(/\.$/, "")}.${hint}`);
    }
    const pr = (await res.json()) as { html_url: string };
    return { url: pr.html_url, created: true };
  }
}

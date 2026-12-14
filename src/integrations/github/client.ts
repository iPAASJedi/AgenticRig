import { git } from "../../util/exec.js";

/**
 * Git and GitHub operations owned by the orchestrator. Agents never push or open PRs
 * themselves: `git push` is on the always-denied list in the PreToolUse guard.
 */
export class GitHubRepo {
  constructor(
    readonly owner: string,
    readonly repo: string,
    private readonly token: string | undefined = process.env.GITHUB_TOKEN,
    private readonly f: typeof fetch = fetch,
  ) {}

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
    return `https://github.com/${this.owner}/${this.repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?expand=1`;
  }

  /**
   * Open a pull request with GITHUB_TOKEN. Without a token, returns the compare URL so a
   * person can open it; the merge gate is always a human reviewing that PR.
   */
  async openPullRequest(p: { head: string; base: string; title: string; body: string; draft: boolean }): Promise<{ url: string; created: boolean }> {
    if (!this.token) return { url: this.compareUrl(p.base, p.head), created: false };
    const res = await this.f(`https://api.github.com/repos/${this.owner}/${this.repo}/pulls`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(p),
    });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      // Retrying after a failure part-way: the pull request may already be open.
      if (res.status === 422 && /already exists/i.test(text)) {
        const list = await this.f(`https://api.github.com/repos/${this.owner}/${this.repo}/pulls?state=open&head=${encodeURIComponent(`${this.owner}:${p.head}`)}`, {
          headers: { Authorization: `Bearer ${this.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
        });
        const open = list.ok ? ((await list.json()) as { html_url: string }[]) : [];
        if (open.length) return { url: open[0].html_url, created: false };
      }
      const hint = res.status === 403 || res.status === 404
        ? ` GITHUB_TOKEN cannot open pull requests on ${this.owner}/${this.repo}. A fine-grained token needs this repository under "Repository access" and "Pull requests: Read and write"; a classic token needs the "repo" scope.`
        : "";
      throw new Error(`GitHub PR creation failed: ${res.status} ${text}.${hint}`);
    }
    const pr = (await res.json()) as { html_url: string };
    return { url: pr.html_url, created: true };
  }
}

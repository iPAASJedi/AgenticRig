import { spawnSync } from "node:child_process";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Run a shell command in cwd and capture its output. Never throws on a non-zero exit. */
export function sh(command: string, cwd: string, timeoutSec = 600, env?: Record<string, string>): ExecResult {
  const r = spawnSync(command, { cwd, shell: true, encoding: "utf8", timeout: timeoutSec * 1000, maxBuffer: 20 * 1024 * 1024, ...(env ? { env } : {}) });
  const timedOut = r.signal === "SIGTERM" || (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return { code: r.status ?? (r.signal ? 124 : 1), stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut };
}

/** Run git with arguments (no shell) and return trimmed stdout; throws on failure. */
export function git(args: string[], cwd: string): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

/** Keep the end of long output, where test runners print failures. */
export function tail(text: string, maxChars = 4000): string {
  return text.length <= maxChars ? text : "...\n" + text.slice(-maxChars);
}

/** Best-effort identity of the person running the harness (until IdP integration). */
export function currentUser(cwd: string): string {
  if (process.env.AGENTICRIG_USER) return process.env.AGENTICRIG_USER;
  const r = spawnSync("git", ["config", "user.email"], { cwd, encoding: "utf8" });
  return (r.stdout ?? "").trim() || process.env.USER || "unknown";
}

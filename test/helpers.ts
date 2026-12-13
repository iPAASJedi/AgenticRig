import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

/** A throwaway git repository with one commit on main. */
export function tempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "agenticrig-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "dev@example.com");
  g("config", "user.name", "Dev");
  writeFileSync(join(dir, "README.md"), "# target\n");
  writeFileSync(join(dir, "package.json"), '{"name":"target"}\n');
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  return dir;
}

/** Harness root with a trailing slash. fileURLToPath decodes spaces (a URL pathname would keep %20). */
export const HARNESS_ROOT = fileURLToPath(new URL("..", import.meta.url));

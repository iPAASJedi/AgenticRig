import { existsSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { SandboxSettings } from "@anthropic-ai/claude-agent-sdk";

/**
 * OS-level isolation for every shell command that runs agent-written code: the agent's own Bash calls
 * (sandboxed by the Agent SDK) and the harness's command sensors such as `npm test` (sandboxed with
 * @anthropic-ai/sandbox-runtime). The command allow-list decides which programs may start; the sandbox
 * decides what they can reach once started, because a test file the agent wrote runs with the test runner.
 * Seatbelt on macOS, bubblewrap and socat on Linux.
 */
export interface SandboxPolicy {
  enabled: boolean;
  /** Refuse to run a command when the sandbox cannot start, rather than running it unsandboxed. */
  failIfUnavailable: boolean;
  /** Hosts sandboxed commands may reach. Empty: no network at all. */
  allowedDomains: string[];
  /** Let commands open listening sockets on localhost (test servers). Not a route out of the machine. */
  allowLocalBinding: boolean;
  /** Extra files or folders sandboxed commands may not read; common credential stores are hidden already. */
  denyRead: string[];
}

/** Model-provider credentials: the agent process needs them to call the model; its shell commands never do. */
export const MODEL_CREDENTIAL_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "GOOGLE_APPLICATION_CREDENTIALS",
];

const expandHome = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

/**
 * Repository paths sandboxed commands may not write: git internals (a planted hook would run outside any
 * sandbox the next time git runs), the harness's own evidence and state, and agent settings.
 */
export function repoDenyWrite(cwd: string): string[] {
  return [".git", ".agenticrig", ".claude"].map((p) => join(cwd, p));
}

/** Files sandboxed commands may not read: .env files at the repository root plus the configured extras. */
export function denyReadPaths(cwd: string, policy: SandboxPolicy): string[] {
  const envFiles = existsSync(cwd) ? readdirSync(cwd).filter((f) => f === ".env" || f.startsWith(".env.")).map((f) => join(cwd, f)) : [];
  const extra = policy.denyRead.map(expandHome).map((p) => (isAbsolute(p) ? p : resolve(cwd, p)));
  return [...new Set([...envFiles, ...extra])];
}

/**
 * Agent SDK sandbox settings for one stage session. Strict: no unsandboxed retries (the agent cannot set
 * dangerouslyDisableSandbox), unknown hosts refused without asking, git internals and harness state read-only,
 * and model credentials removed from the environment of every shell command.
 */
export function agentSandbox(policy: SandboxPolicy, cwd: string, env: NodeJS.ProcessEnv | Record<string, string | undefined>): SandboxSettings | undefined {
  if (!policy.enabled) return undefined;
  const present = MODEL_CREDENTIAL_VARS.filter((v) => env[v] !== undefined);
  return {
    enabled: true,
    failIfUnavailable: policy.failIfUnavailable,
    // Sandboxing does not approve commands: the stage's tool list and the PreToolUse guard still decide.
    autoAllowBashIfSandboxed: false,
    allowUnsandboxedCommands: false,
    network: { allowedDomains: policy.allowedDomains, strictAllowlist: true, allowLocalBinding: policy.allowLocalBinding },
    filesystem: { denyWrite: repoDenyWrite(cwd), denyRead: denyReadPaths(cwd, policy) },
    credentials: { preset: "standard", envVars: present.map((name) => ({ name, mode: "deny" as const })) },
  };
}

type SandboxRuntime = typeof import("@anthropic-ai/sandbox-runtime");
let runtime: { key: string; manager: SandboxRuntime["SandboxManager"] } | undefined;

/** Overridable in tests. */
export const sandboxLoader = { load: (): Promise<SandboxRuntime> => import("@anthropic-ai/sandbox-runtime") };

export type WrapResult = { ok: true; command: string; sandboxed: boolean; note?: string } | { ok: false; reason: string };

/**
 * Wrap a harness command (a command sensor such as `npm test`) so it runs inside the sandbox. Tests run code
 * the agents wrote, so they get the same limits as the agents' own shell: no network beyond allowedDomains,
 * no writes to git internals or harness state, no reads of .env files or credential stores, and none of the
 * harness's or the model provider's credentials in their environment (see commandEnv in guards/env.ts).
 */
export async function wrapForSandbox(command: string, cwd: string, policy: SandboxPolicy): Promise<WrapResult> {
  if (!policy.enabled) return { ok: true, command, sandboxed: false };
  const unavailable = (why: string): WrapResult =>
    policy.failIfUnavailable
      ? { ok: false, reason: `The command sandbox is not available (${why}), so \`${command}\` was not run. Install what is missing, or set guardrails.sandbox.failIfUnavailable to false to run unsandboxed (not recommended).` }
      : { ok: true, command, sandboxed: false, note: `ran unsandboxed: ${why}` };
  try {
    const { SandboxManager } = await sandboxLoader.load();
    if (!SandboxManager.isSupportedPlatform()) return unavailable("unsupported platform");
    const deps = SandboxManager.checkDependencies();
    if (deps.errors.length) return unavailable(deps.errors.join("; "));
    const config = {
      network: { allowedDomains: policy.allowedDomains, deniedDomains: [], strictAllowlist: true, allowLocalBinding: policy.allowLocalBinding },
      filesystem: { denyRead: [...denyReadPaths(cwd, policy), ...SENSOR_DENY_READ.map(expandHome).filter((p) => existsSync(p))], allowWrite: [cwd, tmpdir()], denyWrite: repoDenyWrite(cwd) },
    };
    const key = JSON.stringify(config);
    if (runtime?.key !== key) {
      if (runtime) await runtime.manager.reset();
      await SandboxManager.initialize(config);
      runtime = { key, manager: SandboxManager };
    }
    return { ok: true, command: await SandboxManager.wrapWithSandbox(command), sandboxed: true };
  } catch (e) {
    return unavailable(e instanceof Error ? e.message : String(e));
  }
}

/** Credential stores hidden from harness-run commands (the Agent SDK hides the same set from agent commands). */
const SENSOR_DENY_READ = ["~/.ssh", "~/.aws", "~/.config/gcloud", "~/.azure", "~/.gnupg", "~/.config/gh", "~/.netrc", "~/.docker/config.json", "~/.kube"];

/** Stop the sandbox proxies (end of a run). */
export async function resetSandbox(): Promise<void> {
  if (runtime) await runtime.manager.reset();
  runtime = undefined;
}

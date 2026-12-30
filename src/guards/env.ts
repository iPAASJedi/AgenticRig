import { MODEL_CREDENTIAL_VARS } from "./sandbox.js";

/**
 * Environment allow-list for agent sessions and harness-run commands. Only named variables pass;
 * everything else in the harness's environment (integration tokens, cloud keys, other people's secrets
 * exported in a shell) stays behind. A deny-list fails open when someone exports a new secret; this fails closed.
 */
const BASE_VARS = [
  // Process and locale basics.
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LANGUAGE", "TZ", "TMPDIR", "TMP", "TEMP",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "CI",
  // Corporate proxies and CA bundles, so the agent can reach the model API.
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE",
  // Build and test toolchains the stage commands use.
  "JAVA_HOME", "MAVEN_HOME", "GRADLE_USER_HOME", "GOPATH", "GOROOT", "GOCACHE", "GOFLAGS",
  "VIRTUAL_ENV", "PYENV_ROOT", "CONDA_PREFIX", "NVM_DIR", "VOLTA_HOME",
];

/** Model-provider settings the agent process needs (credentials are removed again from its shell commands by the sandbox). */
const MODEL_VARS = [
  ...MODEL_CREDENTIAL_VARS,
  "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_VERTEX_PROJECT_ID", "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_FOUNDRY_BASE_URL", "CLOUD_ML_REGION", "GOOGLE_CLOUD_PROJECT",
  "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_PROFILE", "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
];

/** Claude Code's own switches (CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_MAX_OUTPUT_TOKENS, ...), locale and telemetry settings. */
const ALLOWED_PREFIXES = ["LC_", "CLAUDE_CODE_", "OTEL_"];

/** The harness's integration credentials and settings: never passed on, even when listed in agentEnvAllow. */
const HARNESS_PREFIXES = ["GITHUB_", "GH_", "JIRA_", "CONFLUENCE_", "AGENTICRIG_"];
export const isHarnessVar = (k: string) => HARNESS_PREFIXES.some((p) => k.startsWith(p));

function pick(env: NodeJS.ProcessEnv | Record<string, string | undefined>, names: Set<string>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || isHarnessVar(k)) continue;
    if (names.has(k) || ALLOWED_PREFIXES.some((p) => k.startsWith(p))) out[k] = v;
  }
  return out;
}

/** Environment for an agent session: the allow-list plus guardrails.agentEnvAllow. */
export function agentEnv(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env, extraAllow: string[] = []): Record<string, string | undefined> {
  const out = pick(env, new Set([...BASE_VARS, ...MODEL_VARS, ...extraAllow]));
  out.CLAUDE_AGENT_SDK_CLIENT_APP = "agenticrig/0.1.0";
  return out;
}

/** Environment for harness-run commands (command sensors): like an agent's shell, so no model credentials either. */
export function commandEnv(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env, extraAllow: string[] = []): Record<string, string> {
  const credentials = new Set(MODEL_CREDENTIAL_VARS);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(pick(env, new Set([...BASE_VARS, ...MODEL_VARS.filter((m) => !credentials.has(m)), ...extraAllow])))) {
    if (v !== undefined && !credentials.has(k)) out[k] = v;
  }
  return out;
}

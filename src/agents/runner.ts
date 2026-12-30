import { query, type McpServerConfig, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AuditLog } from "../evidence/audit.js";
import { buildHooks } from "../guards/hooks.js";
import type { StagePolicy } from "../guards/policy.js";
import { agentEnv } from "../guards/env.js";
import { agentSandbox, type SandboxPolicy } from "../guards/sandbox.js";

/** What the runner needs to know about a stage: delivery stages and planning stages both fit. */
export interface RunnableStage {
  id: string;
  tools: string[];
  maxTurns: number;
}

export interface StageRequest {
  runId: string;
  stage: RunnableStage;
  /** Role instructions from the stage's prompt file, appended to the system prompt. */
  role: string;
  /** The task for this attempt (first attempt) or the sensor feedback (retries). */
  prompt: string;
  cwd: string;
  model: string;
  maxBudgetUsd: number;
  policy: StagePolicy;
  audit: AuditLog;
  outputSchema: Record<string, unknown>;
  /** Session to resume on retries, so the agent keeps its context and sees the feedback. */
  resumeSessionId?: string;
  /** Extra tools this stage may call (e.g. read-only Jira MCP tools). */
  extraAllowedTools: string[];
  mcpServers: Record<string, McpServerConfig>;
  pluginPaths: string[];
  /** Plugin-qualified skills this stage may load (the SDK hides and rejects all others). */
  skills?: string[];
  abort: AbortController;
}

export interface StageResponse {
  ok: boolean;
  sessionId?: string;
  costUsd: number;
  turns: number;
  text: string;
  structured?: unknown;
  error?: string;
  /** Tool calls the guards denied during this attempt (drift attempts). */
  denials: { tool: string; reason: string }[];
  /** Skills the agent loaded during this attempt. */
  skillsUsed?: string[];
}

export interface AgentRunner {
  run(req: StageRequest): Promise<StageResponse>;
}

/**
 * Build the subprocess environment for an agent session from an allow-list (see guards/env.ts).
 * Harness integration credentials (GitHub, Jira, Confluence) never pass, whatever the config says.
 */
export function sanitizeAgentEnv(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env, extraAllow: string[] = []): Record<string, string | undefined> {
  return agentEnv(env, extraAllow);
}

export interface SdkRunnerOptions {
  /** OS sandbox for the agent's shell commands (guardrails.sandbox). */
  sandbox?: SandboxPolicy;
  /** Extra environment variable names agents may see (guardrails.agentEnvAllow). */
  envAllow?: string[];
}

/** Runs one stage as one scoped Claude Agent SDK session. */
export class SdkAgentRunner implements AgentRunner {
  constructor(private readonly opts: SdkRunnerOptions = {}) {}

  async run(req: StageRequest): Promise<StageResponse> {
    const env = sanitizeAgentEnv(process.env, this.opts.envAllow);
    const sandbox = this.opts.sandbox ? agentSandbox(this.opts.sandbox, req.cwd, env) : undefined;
    const denials: { tool: string; reason: string }[] = [];
    const skillsUsed: string[] = [];
    const hooks = buildHooks({ runId: req.runId, policy: req.policy, audit: req.audit, onDeny: (tool, reason) => denials.push({ tool, reason }), onSkill: (name) => { if (!skillsUsed.includes(name)) skillsUsed.push(name); } });
    let sessionId: string | undefined = req.resumeSessionId;
    let result: Extract<SDKMessage, { type: "result" }> | undefined;

    const q = query({
      prompt: req.prompt,
      options: {
        cwd: req.cwd,
        model: req.model,
        maxTurns: req.stage.maxTurns,
        maxBudgetUsd: req.maxBudgetUsd,
        abortController: req.abort,
        resume: req.resumeSessionId,
        systemPrompt: { type: "preset", preset: "claude_code", append: req.role },
        // Base tool set and auto-approved tools are the same list: least privilege per stage.
        // The Skill tool is added only when the stage has skills; the skills option below is the allow-list.
        tools: [...req.stage.tools, ...(req.skills?.length ? ["Skill"] : [])],
        allowedTools: [...req.stage.tools, ...(req.skills?.length ? ["Skill"] : []), ...req.extraAllowedTools],
        skills: req.skills ?? [],
        // Anything not pre-approved is denied rather than prompting: runs are headless.
        // Every call that is allowed still passes the PreToolUse guard (see guards/hooks.ts).
        permissionMode: "dontAsk",
        hooks,
        mcpServers: req.mcpServers,
        plugins: req.pluginPaths.map((path) => ({ type: "local" as const, path })),
        // Load the target repo's CLAUDE.md and project rules: the repo's own guides.
        settingSources: ["project"],
        outputFormat: { type: "json_schema", schema: req.outputSchema },
        env,
        // Shell commands run agent-written code (tests, builds): the OS sandbox limits what they can reach.
        ...(sandbox ? { sandbox } : {}),
      },
    });

    try {
      for await (const msg of q) {
        if ("session_id" in msg && typeof msg.session_id === "string") sessionId = msg.session_id;
        if (msg.type === "result") result = msg;
      }
    } catch (e) {
      return { ok: false, sessionId, costUsd: result?.total_cost_usd ?? 0, turns: result?.num_turns ?? 0, text: "", error: String(e), denials, skillsUsed };
    }

    if (!result) return { ok: false, sessionId, costUsd: 0, turns: 0, text: "", error: "no result message", denials, skillsUsed };
    if (result.subtype !== "success") {
      return { ok: false, sessionId, costUsd: result.total_cost_usd, turns: result.num_turns, text: "", error: result.subtype, denials, skillsUsed };
    }
    return {
      ok: !result.is_error,
      sessionId,
      costUsd: result.total_cost_usd,
      turns: result.num_turns,
      text: result.result,
      structured: result.structured_output,
      denials,
      skillsUsed,
    };
  }
}

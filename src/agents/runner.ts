import { query, type McpServerConfig, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AuditLog } from "../evidence/audit.js";
import { buildHooks } from "../guards/hooks.js";
import type { StagePolicy } from "../guards/policy.js";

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
}

export interface AgentRunner {
  run(req: StageRequest): Promise<StageResponse>;
}

/** Runs one stage as one scoped Claude Agent SDK session. */
export class SdkAgentRunner implements AgentRunner {
  async run(req: StageRequest): Promise<StageResponse> {
    const denials: { tool: string; reason: string }[] = [];
    const hooks = buildHooks({ runId: req.runId, policy: req.policy, audit: req.audit, onDeny: (tool, reason) => denials.push({ tool, reason }) });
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
        tools: req.stage.tools,
        allowedTools: [...req.stage.tools, ...req.extraAllowedTools],
        // Anything not pre-approved is denied rather than prompting: runs are headless.
        // Every call that is allowed still passes the PreToolUse guard (see guards/hooks.ts).
        permissionMode: "dontAsk",
        hooks,
        mcpServers: req.mcpServers,
        plugins: req.pluginPaths.map((path) => ({ type: "local" as const, path })),
        // Load the target repo's CLAUDE.md and project rules: the repo's own guides.
        settingSources: ["project"],
        outputFormat: { type: "json_schema", schema: req.outputSchema },
        env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: "agenticrig/0.1.0" },
      },
    });

    try {
      for await (const msg of q) {
        if ("session_id" in msg && typeof msg.session_id === "string") sessionId = msg.session_id;
        if (msg.type === "result") result = msg;
      }
    } catch (e) {
      return { ok: false, sessionId, costUsd: result?.total_cost_usd ?? 0, turns: result?.num_turns ?? 0, text: "", error: String(e), denials };
    }

    if (!result) return { ok: false, sessionId, costUsd: 0, turns: 0, text: "", error: "no result message", denials };
    if (result.subtype !== "success") {
      return { ok: false, sessionId, costUsd: result.total_cost_usd, turns: result.num_turns, text: "", error: result.subtype, denials };
    }
    return {
      ok: !result.is_error,
      sessionId,
      costUsd: result.total_cost_usd,
      turns: result.num_turns,
      text: result.result,
      structured: result.structured_output,
      denials,
    };
  }
}

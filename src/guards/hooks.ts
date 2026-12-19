import type { HookCallbackMatcher, HookEvent, HookInput, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import type { AuditLog } from "../evidence/audit.js";
import { evaluateToolCall, type StagePolicy } from "./policy.js";

/** Summarise a tool input for the audit log without copying file contents into it. */
function auditInput(input: unknown): Record<string, unknown> {
  const i = (input ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of ["file_path", "path", "pattern", "command", "notebook_path", "subagent_type", "description", "skill"]) {
    if (k in i) out[k] = i[k];
  }
  for (const k of ["content", "new_string", "old_string"]) {
    if (typeof i[k] === "string") out[`${k}_chars`] = (i[k] as string).length;
  }
  return out;
}

export interface HookContext {
  runId: string;
  policy: StagePolicy;
  audit: AuditLog;
  /** Called on every denial so the orchestrator can count drift attempts. */
  onDeny?: (tool: string, reason: string) => void;
  /** Called when the agent loads a skill it is allowed to use. */
  onSkill?: (name: string) => void;
}

/**
 * Hooks registered on every stage session.
 * PreToolUse = guide: deny before the action happens (holds even in bypassPermissions mode).
 * PostToolUse = record: append what actually ran to the hash-chained audit log.
 */
export function buildHooks(ctx: HookContext): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const pre = async (input: HookInput): Promise<HookJSONOutput> => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
    const decision = evaluateToolCall(input.tool_name, toolInput, ctx.policy);
    ctx.audit.write({
      type: "tool.pre", runId: ctx.runId, stage: ctx.policy.stage, tool: input.tool_name,
      input: auditInput(toolInput), allowed: decision.allow,
      reason: decision.allow ? undefined : decision.reason,
      category: decision.allow ? undefined : decision.category,
    });
    if (decision.allow) {
      if (input.tool_name === "Skill") ctx.onSkill?.(String(toolInput.skill ?? ""));
      return {};
    }
    ctx.onDeny?.(input.tool_name, decision.reason);
    return {
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: decision.reason },
    };
  };

  const post = async (input: HookInput): Promise<HookJSONOutput> => {
    if (input.hook_event_name !== "PostToolUse") return {};
    ctx.audit.write({
      type: "tool.post", runId: ctx.runId, stage: ctx.policy.stage, tool: input.tool_name,
      input: auditInput(input.tool_input), durationMs: input.duration_ms,
    });
    return {};
  };

  /** Tools outside the stage's tool list are refused by the permission mode; record those too. */
  const denied = async (input: HookInput): Promise<HookJSONOutput> => {
    if (input.hook_event_name !== "PermissionDenied") return {};
    const reason = `${input.tool_name} is not on the ${ctx.policy.stage} stage's tool list (${input.reason})`;
    ctx.audit.write({ type: "tool.denied", runId: ctx.runId, stage: ctx.policy.stage, tool: input.tool_name, reason });
    ctx.onDeny?.(input.tool_name, reason);
    return {};
  };

  return {
    PreToolUse: [{ hooks: [pre], onFailure: "block" }],
    PostToolUse: [{ hooks: [post] }],
    PermissionDenied: [{ hooks: [denied] }],
  };
}

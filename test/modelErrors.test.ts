import { test } from "node:test";
import assert from "node:assert/strict";
import { customHeaders, modelAccessError } from "../src/agents/modelErrors.js";
import type { AgentRunner, StageRequest } from "../src/agents/runner.js";
import { loadConfig } from "../src/config/load.js";
import { AutoApproveGate } from "../src/gates/gates.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { DryRunRunner } from "../src/agents/dryRun.js";
import { HARNESS_ROOT, tempRepo } from "./helpers.js";

const WS = "Error: Claude Code returned an error result: API Error: 400 This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header with the ID of the workspace to use.";

test("model access errors are recognised with a hint; ordinary agent errors are not", () => {
  assert.match(modelAccessError(WS)!, /ANTHROPIC_CUSTOM_HEADERS=anthropic-workspace-id: wrkspc_/);
  assert.match(modelAccessError("API Error: 401 invalid x-api-key")!, /rejected/);
  assert.match(modelAccessError("API Error: 400 Your credit balance is too low")!, /credit/);
  assert.equal(modelAccessError("error_max_turns"), undefined);
  assert.equal(modelAccessError("API Error: 400 prompt is too long"), undefined);
});

test("ANTHROPIC_CUSTOM_HEADERS is parsed the way Claude Code reads it", () => {
  assert.deepEqual(customHeaders({ ANTHROPIC_CUSTOM_HEADERS: "anthropic-workspace-id: wrkspc_01Abc\nx-team: platform" }), { "anthropic-workspace-id": "wrkspc_01Abc", "x-team": "platform" });
  assert.deepEqual(customHeaders({}), {});
});

test("a model access error stops the run at once, and the next run resumes the stage", async () => {
  const repo = tempRepo();
  const lc = await loadConfig(`${HARNESS_ROOT}agenticrig.config.yaml`);
  let calls = 0;
  const failing: AgentRunner = { run: async (r: StageRequest) => { calls++; return { ok: false, sessionId: "s", costUsd: 0, turns: 0, text: "", denials: [], error: WS }; } };
  const s = await new Orchestrator(lc, { runner: failing, gate: new AutoApproveGate(), repo, dryRun: true, log: () => {} }).run("MA-1");
  assert.equal(calls, 1, "no retries");
  assert.equal(s.status, "escalated");
  assert.match(s.reason!, /^Model access: This API key belongs to the organization/);
  assert.equal(s.stages.intake?.status, "pending");
  const again = await new Orchestrator(lc, { runner: new DryRunRunner("MA-1"), gate: new AutoApproveGate(), repo, dryRun: true, log: () => {} }).run("MA-1");
  assert.equal(again.status, "done", again.reason);
});

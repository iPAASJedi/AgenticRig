import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { STAGE_OUTPUT_SCHEMAS } from "../src/agents/outputs.js";
import { loadConfig, rolePrompt } from "../src/config/load.js";
import { PLAN_OUTPUT_SCHEMAS } from "../src/planning/types.js";
import { taskPrompt } from "../src/orchestrator/prompt.js";
import type { RunState } from "../src/orchestrator/state.js";
import { HARNESS_ROOT } from "./helpers.js";

const lc = await loadConfig(`${HARNESS_ROOT}agenticrig.config.yaml`);
const read = (p: string) => readFileSync(`${HARNESS_ROOT}${p}`, "utf8");

test("every role prompt names every field its stage must return", () => {
  for (const st of lc.config.stages) {
    const schema = STAGE_OUTPUT_SCHEMAS[st.id] as { required?: string[] } | undefined;
    const text = read(st.prompt);
    for (const f of schema?.required ?? ["summary"]) assert.match(text, new RegExp(`\\b${f}\\b`), `${st.prompt} does not mention "${f}"`);
  }
  for (const [stage, path] of Object.entries(lc.config.planning.prompts)) {
    const schema = PLAN_OUTPUT_SCHEMAS[stage as keyof typeof PLAN_OUTPUT_SCHEMAS] as { required: string[] };
    for (const f of schema.required) assert.match(read(path), new RegExp(`\\b${f}\\b`), `${path} does not mention "${f}"`);
  }
});

test("role prompts get the shared operating principles in front", () => {
  const p = rolePrompt(lc, "prompts/reviewer.md");
  assert.match(p, /^# Operating principles for every AgenticRig agent/);
  assert.match(p, /\n---\n\nYou are a \*\*staff engineer/);
  const none = rolePrompt({ ...lc, config: { ...lc.config, project: { ...lc.config.project, promptPreamble: "" } } }, "prompts/reviewer.md");
  assert.match(none, /^You are a \*\*staff engineer/);
});

test("review and release get the run facts they cannot read themselves", () => {
  const s = {
    runId: "R1", issueKey: "X-1", tier: "high", tierReasons: ["label phi"], baseRef: "abc123", branch: "agenticrig/X-1", commit: "def456",
    gates: { spec: { status: "approved", by: "po@example.com", at: "2026-12-13T10:00:00Z" } }, stages: { build: { status: "passed", attempts: 1, costUsd: 0, summary: "Built it." } },
    filePlan: [], criteria: [{ id: "AC1", criterion: "x", tests: [], covered: true }], questions: [],
  } as unknown as RunState;
  const item = { key: "X-1", summary: "s", description: "", issueType: "Story", status: "", labels: [], components: [], url: "u" };
  const review = taskPrompt(lc.config.stages.find((x) => x.id === "review")!, item, s, []);
  assert.match(review, /Approvals so far: spec by po@example\.com/);
  assert.match(review, /git diff abc123\.\.\.HEAD/);
  assert.match(review, /- build: Built it\./);
  const release = taskPrompt(lc.config.stages.find((x) => x.id === "release")!, item, s, []);
  assert.match(release, /Review coverage: AC1 covered/);
  assert.doesNotMatch(release, /git diff/, "release has no shell");
  assert.doesNotMatch(taskPrompt(lc.config.stages[0], item, s, []), /Run facts/);
});

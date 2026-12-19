import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { PlanStageId, StageId } from "../src/config/schema.js";
import { loadConfig, skillsFor } from "../src/config/load.js";
import { evaluateToolCall } from "../src/guards/policy.js";
import { buildHooks } from "../src/guards/hooks.js";
import { AuditLog } from "../src/evidence/audit.js";
import { taskPrompt } from "../src/orchestrator/prompt.js";
import type { RunState } from "../src/orchestrator/state.js";
import { HARNESS_ROOT } from "./helpers.js";

const withPacks = (packs: string, extra = "") => {
  const dir = mkdtempSync(join(tmpdir(), "skills-"));
  const base = readFileSync(`${HARNESS_ROOT}agenticrig.config.yaml`, "utf8");
  writeFileSync(join(dir, "agenticrig.config.yaml"), base.replace(/packs:\n(.|\n)*$/, `packs:\n${packs}\n${extra}`));
  return loadConfig(join(dir, "agenticrig.config.yaml"));
};
const lc = await withPacks("  - packs/core\n  - packs/hls");

test("every pack skill is a valid SKILL.md whose name matches its folder", () => {
  for (const pack of ["core", "hls"]) {
    const dir = `${HARNESS_ROOT}packs/${pack}/skills`;
    for (const name of readdirSync(dir)) {
      const text = readFileSync(join(dir, name, "SKILL.md"), "utf8");
      const fm = parse(text.match(/^---\n([\s\S]*?)\n---/)![1]) as { name: string; description: string };
      assert.equal(fm.name, name);
      assert.ok(fm.description.length > 40 && fm.description.length < 1024, `${name}: description length`);
      assert.match(fm.description, /Use (when|whenever)/, `${name}: description says when to use it`);
    }
  }
  assert.equal(lc.skills.length, 17);
});

test("every stage, delivery and planning, gets core skills; the HLS pack adds phi-handling everywhere", async () => {
  for (const st of [...StageId.options, ...PlanStageId.options]) {
    const names = skillsFor(lc, st).map((s) => s.qualified);
    assert.ok(names.some((n) => n.startsWith("agenticrig-core:")), `${st} has no core skill`);
    assert.ok(names.includes("agenticrig-hls:phi-handling"), `${st} lacks phi-handling`);
  }
  assert.deepEqual(skillsFor(await withPacks("  - packs/core"), "design").map((s) => s.name), ["solution-design", "adr-writing", "secure-coding"]);
});

test("skills a role prompt tells the agent to load are enabled for that stage", async () => {
  const known = new Set(lc.skills.map((s) => s.name));
  const prompts: [string, string][] = [
    ...lc.config.stages.map((s): [string, string] => [s.id, s.prompt]),
    ...Object.entries(lc.config.planning.prompts),
  ];
  const coreOnly = await withPacks("  - packs/core");
  for (const [stage, path] of prompts) {
    const named = [...readFileSync(`${HARNESS_ROOT}${path}`, "utf8").matchAll(/`([a-z0-9-]+)`/g)].map((m) => m[1]).filter((n) => known.has(n));
    assert.ok(named.length, `${path} names no skill`);
    const enabled = skillsFor(coreOnly, stage).map((s) => s.name);
    for (const n of named) assert.ok(enabled.includes(n), `${path} names "${n}" but stage ${stage} does not enable it`);
  }
});

test("an unknown skill fails at load time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skills-"));
  const cfg = readFileSync(`${HARNESS_ROOT}agenticrig.config.yaml`, "utf8").replace("    prompt: prompts/release.md\n", "    prompt: prompts/release.md\n    skills: [release-runbok]\n");
  writeFileSync(join(dir, "agenticrig.config.yaml"), cfg);
  await assert.rejects(() => loadConfig(join(dir, "agenticrig.config.yaml")), /Unknown skill "release-runbok" \(stage release\)/);
});

test("guard: only the stage's skills, by their full name", () => {
  const policy = { stage: "review", cwd: "/repo", writeScope: [], bashAllow: [], protectedPaths: [], contentSensors: [], skills: skillsFor(lc, "review").map((s) => s.qualified) };
  assert.equal(evaluateToolCall("Skill", { skill: "agenticrig-core:code-review" }, policy).allow, true);
  const bare = evaluateToolCall("Skill", { skill: "code-review" }, policy);
  assert.equal(bare.allow, false);
  assert.match((bare as { reason: string }).reason, /Use the full skill name "agenticrig-core:code-review"/);
  const other = evaluateToolCall("Skill", { skill: "agenticrig-core:release-runbook" }, policy);
  assert.match((other as { reason: string }).reason, /not enabled for stage "review"/);
});

test("skill loads are recorded in the audit log and reported", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skills-audit-"));
  const audit = new AuditLog(join(dir, "audit.jsonl"));
  const used: string[] = [];
  const policy = { stage: "design", cwd: dir, writeScope: [], bashAllow: [], protectedPaths: [], contentSensors: [], skills: ["agenticrig-core:adr-writing"] };
  const pre = buildHooks({ runId: "R", policy, audit, onSkill: (n) => used.push(n) }).PreToolUse![0].hooks[0];
  await pre({ hook_event_name: "PreToolUse", tool_name: "Skill", tool_input: { skill: "agenticrig-core:adr-writing" } } as never, undefined, { signal: new AbortController().signal });
  assert.deepEqual(used, ["agenticrig-core:adr-writing"]);
  assert.match(readFileSync(join(dir, "audit.jsonl"), "utf8"), /"skill":"agenticrig-core:adr-writing"/);
});

test("the task lists the stage's skills by full name with what each is for", () => {
  const item = { key: "X-1", summary: "s", description: "", issueType: "Story", status: "", labels: [], components: [], url: "u" };
  const s = { runId: "R", tier: "medium", tierReasons: [], baseRef: "b", branch: "", gates: {}, stages: {}, filePlan: [], criteria: [], questions: [] } as unknown as RunState;
  const p = taskPrompt(lc.config.stages.find((x) => x.id === "test")!, item, s, ["test/**"], skillsFor(lc, "test"));
  assert.match(p, /## Skills for this stage/);
  assert.match(p, /- `agenticrig-core:test-design`: Design reliable tests/);
  assert.match(p, /- `agenticrig-hls:fhir-r4-validation`:/);
});

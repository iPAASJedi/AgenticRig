import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DesignOutput } from "../src/agents/outputs.js";
import { checkDesign } from "../src/orchestrator/designCheck.js";
import { evaluateToolCall } from "../src/guards/policy.js";
import { tempRepo } from "./helpers.js";

const TEST_SCOPE = ["test/**", "tests/**", "**/*.test.*", "**/*.spec.*", "**/__tests__/**"];
const PROTECTED = [".env", ".env.*", ".git/**", ".agenticrig/**", "agenticrig.config.yaml"];

function setup(doc: string) {
  const repo = tempRepo();
  mkdirSync(join(repo, "docs/agenticrig/X-1"), { recursive: true });
  writeFileSync(join(repo, "docs/agenticrig/X-1/design.md"), doc);
  return { cwd: repo, designPath: "docs/agenticrig/X-1/design.md", criteria: ["AC1", "AC2"], protectedPaths: PROTECTED, testScope: TEST_SCOPE };
}

const good: DesignOutput = {
  filePlan: ["src/notifications/**", "src/app.ts"],
  criteriaTrace: [
    { criterion: "AC1", approach: "New preferences module with zod validation.", files: ["src/notifications/preferences.ts"] },
    { criterion: "AC2", approach: "Route returns 422 on invalid input.", files: ["src/app.ts", "test/notifications.test.ts"] },
  ],
  newDependencies: [], adrs: [], risks: [], openQuestions: [], summary: "s",
};
const doc = "## Acceptance criteria trace\nAC1 ... AC2 ...\n## File plan\n| src/notifications/** | create |\n| src/app.ts | modify |\n";

test("a narrow, traced, consistent design passes", () => {
  assert.deepEqual(checkDesign(good, setup(doc)), []);
});

test("file plan: too broad, tests, protected, outside the repo, duplicates", () => {
  const p = checkDesign({ ...good, filePlan: ["**", "src/**", "**/*.ts", "test/notifications.test.ts", "src/x/y.spec.ts", ".env.local", "../other/x.ts", "src/app.ts", "src/app.ts"] }, setup(doc)).join("\n");
  for (const m of [/"\*\*" is too broad/, /"src\/\*\*" is too broad/, /"\*\*\/\*\.ts" is too broad/, /"test\/notifications\.test\.ts" is a test path/, /"src\/x\/y\.spec\.ts" is a test path/, /"\.env\.local" is or covers a protected path/, /"\.\.\/other\/x\.ts" is not a repo-relative path/, /lists "src\/app\.ts" twice/]) assert.match(p, m);
});

test("trace: every criterion, known ids, files inside the plan; doc agrees with the output", () => {
  const p = checkDesign({ ...good, criteriaTrace: [{ criterion: "AC1", approach: "", files: ["src/other/x.ts"] }, { criterion: "AC9", approach: "a", files: [] }] }, setup("## File plan\nsrc/app.ts\n")).join("\n");
  for (const m of [/no entry for AC2/, /criteria the spec does not have: AC9/, /AC1: say how/, /AC9: list the files/, /AC1: src\/other\/x\.ts not covered by filePlan/, /document does not mention: src\/notifications\/\*\*/, /trace does not mention AC1, AC2/]) assert.match(p, m);
});

test("dependencies need the manifest and a reason; ADRs must exist and be referenced", () => {
  const ctx = setup(doc);
  let p = checkDesign({ ...good, newDependencies: [{ name: "luxon", version: "^3.5.0", reason: "" }], adrs: ["docs/adr/0003-use-luxon.md", "adr/x.md"] }, ctx).join("\n");
  for (const m of [/need the dependency manifest/, /luxon: give the reason/, /"docs\/adr\/0003-use-luxon\.md" is listed but was not written/, /must be a markdown file directly under docs\/adr/]) assert.match(p, m);
  mkdirSync(join(ctx.cwd, "docs/adr"), { recursive: true });
  writeFileSync(join(ctx.cwd, "docs/adr/0003-use-luxon.md"), "# Use luxon\n");
  writeFileSync(join(ctx.cwd, ctx.designPath), doc + "| package.json | modify |\nSee 0003-use-luxon.\n");
  p = checkDesign({ ...good, filePlan: [...good.filePlan, "package.json"], newDependencies: [{ name: "luxon", version: "^3.5.0", reason: "Time zones for quiet hours" }], adrs: ["docs/adr/0003-use-luxon.md"] }, ctx).join("\n");
  assert.equal(p, "");
});

test("the build stage can read tests inside its plan but never write them", () => {
  const repo = tempRepo();
  const policy = {
    stage: "build", cwd: repo, writeScope: ["src/notifications/**"], bashAllow: [], protectedPaths: [], contentSensors: [],
    denyWrite: [{ globs: TEST_SCOPE, reason: "tests are owned by the test stage" }],
  };
  assert.equal(evaluateToolCall("Write", { file_path: join(repo, "src/notifications/prefs.ts"), content: "export {};" }, policy).allow, true);
  const d = evaluateToolCall("Edit", { file_path: join(repo, "src/notifications/prefs.test.ts"), old_string: "a", new_string: "b" }, policy);
  assert.equal(d.allow, false);
  assert.match((d as { reason: string }).reason, /owned by the test stage/);
  assert.equal(evaluateToolCall("Read", { file_path: join(repo, "src/notifications/prefs.test.ts") }, policy).allow, true);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateToolCall, type StagePolicy } from "../src/guards/policy.js";
import { SECRET_SENSOR } from "../src/sensors/patterns.js";
import { loadConfig } from "../src/config/load.js";
import { HARNESS_ROOT } from "./helpers.js";

const hls = await loadConfig(`${HARNESS_ROOT}agenticrig.config.yaml`);
const phiSensor = JSON.parse((await import("node:fs")).readFileSync(`${HARNESS_ROOT}packs/hls/agenticrig-pack.json`, "utf8")).patternSensors;

const policy: StagePolicy = {
  stage: "build", cwd: "/repo", writeScope: ["src/feature/**"], bashAllow: ["npm test", "npx tsc"],
  protectedPaths: hls.config.protectedPaths, contentSensors: [SECRET_SENSOR, ...phiSensor],
};
const deny = (t: string, i: Record<string, unknown>) => {
  const d = evaluateToolCall(t, i, policy);
  assert.equal(d.allow, false, `${t} ${JSON.stringify(i)} should be denied`);
  return (d as { reason: string }).reason;
};
const allow = (t: string, i: Record<string, unknown>) => assert.equal(evaluateToolCall(t, i, policy).allow, true, `${t} ${JSON.stringify(i)} should be allowed`);

test("writes inside the file plan are allowed", () => allow("Write", { file_path: "src/feature/a.ts", content: "export const a = 1;" }));
test("writes outside the file plan are denied with the plan in the reason", () => assert.match(deny("Edit", { file_path: "package.json", new_string: "{}" }), /outside this stage's write scope/));
test("absolute paths outside the repo are denied", () => assert.match(deny("Read", { file_path: "/etc/passwd" }), /outside the repository/));
test("protected paths are denied even for reads", () => assert.match(deny("Read", { file_path: ".env" }), /protected path/));
test("harness config is protected", () => deny("Write", { file_path: "agenticrig.config.yaml", content: "x" }));
test("secrets are blocked before they are written", () => assert.match(deny("Write", { file_path: "src/feature/k.ts", content: 'const k = "AKIAABCDEFGHIJKLMNOP";' }), /secrets/));
test("PHI pattern from the HLS pack blocks a log line", () => assert.match(deny("Write", { file_path: "src/feature/l.ts", content: "logger.info(`matched patient ${p.mrn}`)" }), /phi/));
test("allowed commands run", () => allow("Bash", { command: "npm test -- --runInBand" }));
test("chained commands must all be allowed", () => assert.match(deny("Bash", { command: "npm test && cat README.md" }), /allow-list/));
test("network and key access are always denied", () => { deny("Bash", { command: "npm test && cat ~/.ssh/id_rsa" }); deny("Bash", { command: "curl https://example.com" }); });
test("git push is always denied", () => deny("Bash", { command: "npm test; git push origin main" }));
test("redirection and substitution are denied", () => { deny("Bash", { command: "npm test > out.txt" }); deny("Bash", { command: "npm test $(whoami)" }); });
test("stderr merge is fine", () => allow("Bash", { command: "npm test 2>&1" }));
test("read-only stage cannot write", () => {
  const d = evaluateToolCall("Write", { file_path: "src/feature/a.ts", content: "" }, { ...policy, stage: "discovery", writeScope: [] });
  assert.equal(d.allow, false);
});
test("synthetic SYN- identifiers pass the PHI sensor; other record numbers do not", () => {
  allow("Write", { file_path: "src/feature/fixture.ts", content: 'export const p = { mrn: "SYN-000123", memberId: "SYN-778899" };' });
  deny("Write", { file_path: "src/feature/fixture.ts", content: 'export const p = { mrn: "A1234567" };' });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateToolCall, type StagePolicy } from "../src/guards/policy.js";
import { SECRET_SENSOR } from "../src/sensors/patterns.js";
import { loadConfig } from "../src/config/load.js";
import { ruleTier } from "../src/orchestrator/risk.js";
import { HARNESS_ROOT } from "./helpers.js";

// A target repo config that enables the HLS pack by name (resolved from the harness).
const dir = mkdtempSync(join(tmpdir(), "hls-"));
const base = (await import("node:fs")).readFileSync(`${HARNESS_ROOT}agenticrig.config.yaml`, "utf8");
writeFileSync(join(dir, "agenticrig.config.yaml"), base.replace(/packs:\n(.|\n)*$/, "packs:\n  - packs/core\n  - packs/hls\n"));
const lc = await loadConfig(join(dir, "agenticrig.config.yaml"));
const hls = lc.packs.find((p) => p.name === "hls")!;

const policy: StagePolicy = {
  stage: "build", cwd: "/repo", writeScope: ["**"], bashAllow: [],
  protectedPaths: [...lc.config.protectedPaths, ...hls.protectedPaths], contentSensors: [SECRET_SENSOR, ...hls.patternSensors],
};
const check = (path: string, content: string) => evaluateToolCall("Write", { file_path: path, content }, policy);
const blocked = (path: string, content: string, sensor: string) => {
  const d = check(path, content);
  assert.equal(d.allow, false, `${path}: ${content} should be blocked`);
  assert.match((d as { reason: string }).reason, new RegExp(sensor));
};
const allowed = (path: string, content: string) => assert.equal(check(path, content).allow, true, `${path}: ${content} should be allowed`);

test("pack loads five HIPAA sensors and adds risk rules", () => {
  assert.deepEqual(hls.patternSensors.map((s) => s.name), ["hipaa-identifiers", "hipaa-contact-details-in-data", "hipaa-phi-in-logs", "hipaa-transmission-security", "hipaa-integrity-and-crypto"]);
  assert.ok(lc.config.risk.rules.length > 3);
});

test("Safe Harbor identifiers: realistic values blocked, synthetic ones allowed", () => {
  blocked("test/fixtures/p.ts", 'const p = { ssn: "123-45-6789" };', "hipaa-identifiers");
  blocked("src/seed.ts", 'export const p = { mrn: "A1234567" };', "hipaa-identifiers");
  blocked("test/fixtures/p.json", '{ "memberNumber": "XZ9988776" }', "hipaa-identifiers");
  allowed("test/fixtures/p.ts", 'const p = { mrn: "SYN-000123", memberId: "SYN-778899", accountNumber: "TEST-000001" };');
});

test("contact details: real-looking emails and phones in test data blocked; example.com and 555 allowed", () => {
  blocked("test/fixtures/p.json", '{ "email": "jane.doe@gmail.com" }', "hipaa-contact-details-in-data");
  blocked("data/patients.csv", "Jane,312-867-5309", "hipaa-contact-details-in-data");
  allowed("test/fixtures/p.json", '{ "email": "jane@example.com", "alt": "j@clinic.test", "phone": "312-555-0101" }');
  allowed("src/config.ts", 'export const support = "help@hospital.org";');
});

test("PHI in logs is blocked; ordinary logs are fine", () => {
  blocked("src/a.ts", "logger.info(`registered ${p.familyName}`)", "hipaa-phi-in-logs");
  blocked("app/x.py", 'logging.info("dob %s", patient.dob)', "hipaa-phi-in-logs");
  allowed("src/a.ts", "console.log(`listening on port ${port}`)");
});

test("transmission security: plain http to real hosts blocked; localhost, test domains and XML namespaces allowed", () => {
  blocked("src/client.ts", 'const url = "http://api.partner-hospital.com/fhir";', "hipaa-transmission-security");
  blocked("deploy/values.yaml", "endpoint: ftp://files.example-lab.net/in", "hipaa-transmission-security");
  allowed("src/client.ts", 'const url = "http://localhost:3000/health"; const t = "http://ehr.test/fhir";');
  allowed("src/icon.tsx", '<svg xmlns="http://www.w3.org/2000/svg" />');
  allowed("README.md", "See http://example.org for details");
});

test("integrity and crypto: disabled TLS checks and weak hashing blocked", () => {
  blocked("src/http.ts", "new https.Agent({ rejectUnauthorized: false })", "hipaa-integrity-and-crypto");
  blocked("src/h.ts", "createHash('md5').update(password)", "hipaa-integrity-and-crypto");
  blocked("app/c.py", "requests.get(url, verify=False)", "hipaa-integrity-and-crypto");
  allowed("src/h.ts", "createHash('sha256').update(body)");
});

test("protected clinical data paths cannot be read", () => {
  assert.equal(evaluateToolCall("Read", { file_path: "real-data/extract.csv" }, policy).allow, false);
  assert.equal(evaluateToolCall("Read", { file_path: "inbound/claims.837" }, policy).allow, false);
});

test("pack risk rules raise PHI-related work to high", () => {
  const item = (labels: string[], summary: string) => ({ key: "X-1", summary, description: "", issueType: "Story", status: "", labels, components: [], url: "" });
  assert.equal(ruleTier(item(["phi"], "Add field"), lc.config.risk).tier, "high");
  assert.equal(ruleTier(item([], "Add access audit log for record views"), lc.config.risk).tier, "high");
  assert.equal(ruleTier(item(["docs"], "Fix typo in README"), lc.config.risk).tier, "low");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplicateKeys, errorsOnly, newIssues, validateFhirText } from "../packs/hls/src/fhir/validate.js";
import { outcomeErrors, validateWithServer } from "../packs/hls/src/fhir/external.js";
import { R4_RESOURCE_TYPES } from "../packs/hls/src/fhir/r4.js";
import { evaluateToolCall, type StagePolicy } from "../src/guards/policy.js";
import { SECRET_SENSOR } from "../src/sensors/patterns.js";
import { loadConfig, allContentValidators } from "../src/config/load.js";
import { ruleTier } from "../src/orchestrator/risk.js";
import { runSensor, snapshot } from "../src/sensors/runner.js";
import { HARNESS_ROOT, tempRepo } from "./helpers.js";

const FIX = join(HARNESS_ROOT, "test/fixtures/fhir");
const fixture = (n: string) => readFileSync(join(FIX, n), "utf8");
const rules = (text: string, path = "x.json") => errorsOnly(validateFhirText(text, path)).map((i) => i.rule);

test("valid synthetic Patient, Observation and transaction Bundle pass", () => {
  for (const f of ["patient-valid.json", "observation-valid.json", "bundle-transaction-valid.json"]) {
    assert.deepEqual(validateFhirText(fixture(f), f), [], f);
  }
});

test("R4 has 146 resource types; unknown types are a warning, not an error", () => {
  assert.equal(R4_RESOURCE_TYPES.size, 146);
  const issues = validateFhirText('{"resourceType":"PatientRecord","id":"a"}', "x.json");
  assert.equal(issues.length, 1);
  assert.equal(issues[0].severity, "warning");
});

test("R4 JSON rules: syntax, duplicate keys, null, empty values, arrays, booleans", () => {
  assert.deepEqual(rules('{"resourceType":"Patient", // comment\n}'), ["FHIR-JSON-001"]);
  assert.deepEqual(duplicateKeys('{"a":1,"b":{"a":2},"a":3}'), ["a"]);
  assert.ok(rules('{"resourceType":"Patient","gender":"male","gender":"female"}').includes("FHIR-JSON-002"));
  const bad = rules(fixture("patient-invalid.json"));
  for (const r of ["FHIR-JSON-003", "FHIR-JSON-004", "FHIR-RES-003", "FHIR-PAT-001", "FHIR-PAT-002", "FHIR-STRUCT-002", "FHIR-CHOICE-001", "FHIR-TYPE-004"]) {
    assert.ok(bad.includes(r), `expected ${r} in ${bad.join(", ")}`);
  }
  assert.deepEqual(rules('{"resourceType":"Patient","name":[{"family":""}]}'), ["FHIR-JSON-005"]);
  assert.deepEqual(rules('{"resourceType":"Patient","name":[{}]}'), ["FHIR-JSON-004"]);
  // null as a placeholder inside a primitive array is allowed
  assert.deepEqual(rules('{"resourceType":"Patient","name":[{"given":["Ada",null],"_given":[null,{"extension":[{"url":"http://example.org/x","valueString":"y"}]}]}]}'), []);
});

test("Observation needs status and code; status and value types are checked", () => {
  assert.deepEqual(rules('{"resourceType":"Observation"}').sort(), ["FHIR-CARD-001", "FHIR-CARD-001"]);
  assert.ok(rules('{"resourceType":"Observation","status":"done","code":{"text":"HR"}}').includes("FHIR-OBS-001"));
  assert.ok(rules('{"resourceType":"Observation","status":"final","code":{"text":"HR"},"valueQuantity":{"value":"72"}}').includes("FHIR-TYPE-005"));
  assert.ok(rules('{"resourceType":"Observation","status":"final","code":{"text":"HR"},"effectiveDateTime":"2026-11-02T09:30"}').includes("FHIR-TYPE-004"));
  assert.ok(rules('{"resourceType":"Observation","status":"final","code":{"text":"HR"},"subject":{"reference":"patient 1"}}').includes("FHIR-TYPE-003"));
});

test("Bundle: type, invariants bdl-1/3/4, fullUrl and recursion into entries", () => {
  const bad = rules(fixture("bundle-invalid.json"));
  for (const r of ["FHIR-BDL-002", "FHIR-BDL-003", "FHIR-BDL-004", "FHIR-CARD-001", "FHIR-TYPE-005", "FHIR-JSON-005"]) assert.ok(bad.includes(r), `expected ${r}`);
  assert.ok(rules('{"resourceType":"Bundle"}').includes("FHIR-CARD-001"));
  assert.ok(rules('{"resourceType":"Bundle","type":"bag"}').includes("FHIR-BDL-001"));
  assert.ok(rules('{"resourceType":"Bundle","type":"batch-response","entry":[{"resource":{"resourceType":"Patient"}}]}').includes("FHIR-BDL-005"));
  assert.deepEqual(rules('{"resourceType":"Bundle","type":"searchset","total":1,"entry":[{"fullUrl":"http://example.org/fhir/Patient/1","resource":{"resourceType":"Patient","id":"1"}}]}'), []);
});

test("OperationOutcome and Consent required elements", () => {
  assert.ok(rules('{"resourceType":"OperationOutcome","issue":[]}').includes("FHIR-OO-001"));
  assert.ok(rules('{"resourceType":"OperationOutcome","issue":[{"severity":"bad","code":"x","diagnostics":5}]}').includes("FHIR-OO-002"));
  assert.ok(rules('{"resourceType":"OperationOutcome","issue":[{"severity":"error","code":"x","diagnostics":5}]}').includes("FHIR-OO-003"));
  assert.deepEqual(rules('{"resourceType":"Consent","status":"active"}').sort(), ["FHIR-CARD-001", "FHIR-CARD-001"]);
});

test("ndjson is checked line by line, and files without resourceType are ignored", () => {
  const nd = '{"resourceType":"Patient","gender":"male"}\n{"resourceType":"Patient","gender":"M"}\n';
  const issues = errorsOnly(validateFhirText(nd, "export/Patient.ndjson"));
  assert.equal(issues.length, 1);
  assert.match(issues[0].expression, /^line 2: /);
  assert.deepEqual(validateFhirText('{"name":"not fhir"}', "package.json"), []);
});

test("newIssues counts only errors a change adds", () => {
  const before = '{"resourceType":"Patient","gender":"M"}';
  assert.equal(newIssues(before, '{"resourceType":"Patient","gender":"M","active":true}', "p.json"), "");
  assert.match(newIssues(before, '{"resourceType":"Patient","gender":"M","active":"yes"}', "p.json"), /FHIR-PAT-001/);
});

// Guard: same pack wiring as a real target repo with the HLS pack enabled.
const dir = mkdtempSync(join(tmpdir(), "fhir-"));
const base = readFileSync(`${HARNESS_ROOT}agenticrig.config.yaml`, "utf8");
writeFileSync(join(dir, "agenticrig.config.yaml"), base.replace(/packs:\n(.|\n)*$/, "packs:\n  - packs/core\n  - packs/hls\n"));
const lc = await loadConfig(join(dir, "agenticrig.config.yaml"));
const hls = lc.packs.find((p) => p.name === "hls")!;

test("HLS pack enables the FHIR validator, adds the fhir-r4 sensor to test and build, and raises FHIR work to medium", () => {
  assert.deepEqual(allContentValidators(lc).map((v) => v.id), ["fhir-r4"]);
  assert.equal(lc.config.sensors["fhir-r4"]?.type, "pack");
  for (const id of ["test", "build"]) assert.ok(lc.config.stages.find((s) => s.id === id)!.sensors.includes("fhir-r4"), id);
  assert.ok(!lc.config.stages.find((s) => s.id === "design")!.sensors.includes("fhir-r4"));
  const item = { key: "X-1", summary: "Expose Observation search as FHIR R4", description: "", issueType: "Story", labels: [], components: [], status: "To Do" };
  assert.equal(ruleTier(item as never, lc.config.risk).tier, "medium");
});

test("guard blocks a write that adds FHIR errors, allows valid writes and edits of already-broken files", () => {
  const repo = tempRepo();
  const policy: StagePolicy = {
    stage: "build", cwd: repo, writeScope: ["**"], bashAllow: [], protectedPaths: [],
    contentSensors: [SECRET_SENSOR, ...hls.patternSensors], contentValidators: allContentValidators(lc),
  };
  const write = (p: string, content: string) => evaluateToolCall("Write", { file_path: join(repo, p), content }, policy);
  const bad = write("test/fixtures/patient.json", '{"resourceType":"Patient","name":{"family":"Okafor"}}');
  assert.equal(bad.allow, false);
  assert.match((bad as { reason: string }).reason, /FHIR-STRUCT-002.*must be a JSON array/);
  assert.equal(write("test/fixtures/patient.json", fixture("patient-valid.json")).allow, true);
  assert.equal(write("test/fixtures/obs.json", fixture("observation-valid.json")).allow, true, "FHIR namespace URIs pass the HIPAA transport sensor");
  assert.equal(write("package.json", '{"name":"x","private":true}').allow, true, "non-FHIR JSON is not checked");

  mkdirSync(join(repo, "data"), { recursive: true });
  writeFileSync(join(repo, "data/legacy.json"), '{"resourceType":"Patient","gender":"M"}');
  const edit = (old_string: string, new_string: string) => evaluateToolCall("Edit", { file_path: join(repo, "data/legacy.json"), old_string, new_string }, policy);
  assert.equal(edit('"gender":"M"', '"gender":"M","active":true').allow, true, "existing problems do not block");
  assert.equal(edit('"gender":"M"', '"gender":"male"').allow, true, "fixing is allowed");
  assert.equal(edit('"gender":"M"', '"gender":"M","birthDate":"12/03/1984"').allow, false, "new problems block");
});

test("fhir-r4 sensor fails on changed invalid FHIR files and passes once fixed", async () => {
  const repo = tempRepo();
  const ctx = { cwd: repo, issueKey: "X-1", baseRef: "HEAD", allowedScope: ["**"], packSensors: [], packSensorRunners: lc.packSensors, stageScope: ["**"], stageSnapshot: snapshot(repo, "HEAD") };
  const def = { type: "pack" as const, name: "fhir-r4", options: {} };
  assert.equal((await runSensor("fhir-r4", def, ctx)).ok, true, "nothing changed");
  mkdirSync(join(repo, "test/fixtures"), { recursive: true });
  writeFileSync(join(repo, "test/fixtures/bundle.json"), fixture("bundle-invalid.json"));
  const r = await runSensor("fhir-r4", def, ctx);
  assert.equal(r.ok, false);
  assert.match(r.details, /bdl-3/);
  writeFileSync(join(repo, "test/fixtures/bundle.json"), fixture("bundle-transaction-valid.json"));
  assert.equal((await runSensor("fhir-r4", def, ctx)).ok, true);
});

test("fhir-r4 sensor judges only new problems in files that existed at the base commit", async () => {
  const repo = tempRepo();
  writeFileSync(join(repo, "legacy.json"), '{"resourceType":"Patient","gender":"M"}');
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "legacy"], { cwd: repo });
  const ctx = { cwd: repo, issueKey: "X-1", baseRef: "HEAD", allowedScope: ["**"], packSensors: [], packSensorRunners: lc.packSensors, stageScope: ["**"], stageSnapshot: snapshot(repo, "HEAD") };
  const def = { type: "pack" as const, name: "fhir-r4", options: {} };
  writeFileSync(join(repo, "legacy.json"), '{"resourceType":"Patient","gender":"M","active":true}');
  assert.equal((await runSensor("fhir-r4", def, ctx)).ok, true);
  writeFileSync(join(repo, "legacy.json"), '{"resourceType":"Patient","gender":"M","active":1}');
  assert.equal((await runSensor("fhir-r4", def, ctx)).ok, false);
});

test("$validate: posts Parameters to the type or instance URL and reads the OperationOutcome", async () => {
  const calls: { url: string; body: { parameter: { name: string }[] } }[] = [];
  const reply = (status: number, body: unknown) => (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/fhir+json" } });
  }) as typeof fetch;
  const pat = { resourceType: "Patient", id: "syn-1" };

  const ok = await validateWithServer(pat, "p.json", { base: "https://fhir.example.org/r4/", fetchImpl: reply(200, { resourceType: "OperationOutcome", issue: [{ severity: "information", code: "informational" }] }) });
  assert.deepEqual(ok, []);
  assert.equal(calls[0].url, "https://fhir.example.org/r4/Patient/$validate");

  const invalid = await validateWithServer(pat, "p.json", {
    base: "https://fhir.example.org/r4", mode: "update", profile: "http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient",
    fetchImpl: reply(200, { resourceType: "OperationOutcome", issue: [{ severity: "error", code: "required", diagnostics: "Patient.identifier: minimum required = 1", expression: ["Patient.identifier"] }] }),
  });
  assert.equal(calls[1].url, "https://fhir.example.org/r4/Patient/syn-1/$validate");
  assert.deepEqual(calls[1].body.parameter.map((p) => p.name), ["resource", "mode", "profile"]);
  assert.equal(invalid.length, 1);
  assert.match(invalid[0].diagnostics, /minimum required/);

  const down = await validateWithServer(pat, "p.json", { base: "https://fhir.example.org/r4", fetchImpl: reply(503, {}) });
  assert.match(down[0].diagnostics, /could not be performed.*unknown/);

  assert.equal(outcomeErrors({ issue: [{ severity: "warning", code: "x" }, { severity: "fatal", code: "y" }] }, "f", "R").length, 1);
});

test("pack hls validate-fhir --json prints an OperationOutcome that passes its own checks", () => {
  const out = execFileSync(process.execPath, ["--import", "tsx", join(HARNESS_ROOT, "src/cli.ts"), "pack", "hls", "validate-fhir", join(FIX, "patient-valid.json"), "--json"], { cwd: HARNESS_ROOT, encoding: "utf8" });
  const oo = JSON.parse(out);
  assert.equal(oo.resourceType, "OperationOutcome");
  assert.equal(oo.issue[0].severity, "information");
  assert.deepEqual(validateFhirText(out, "oo.json"), []);
  let failed = "";
  try {
    execFileSync(process.execPath, ["--import", "tsx", join(HARNESS_ROOT, "src/cli.ts"), "pack", "hls", "validate-fhir", join(FIX, "bundle-invalid.json"), "--json"], { cwd: HARNESS_ROOT, encoding: "utf8" });
  } catch (e) {
    failed = (e as { stdout: string }).stdout;
  }
  const bad = JSON.parse(failed);
  assert.ok(bad.issue.length >= 5);
  assert.deepEqual(errorsOnly(validateFhirText(failed, "oo.json")), []);
});

test("official validator: passes R4, IGs and terminology server, and reads single and multi-file output", async () => {
  const { validateWithJar } = await import("../packs/hls/src/fhir/external.js");
  // A stand-in for `java` that records its arguments and writes what the HL7 validator writes to -output.
  const bin = mkdtempSync(join(tmpdir(), "fakejava-"));
  const jar = join(bin, "validator_cli.jar");
  writeFileSync(jar, "");
  writeFileSync(join(bin, "java"), `#!/usr/bin/env node
const fs = require("fs"); const a = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(join(bin, "args.json"))}, JSON.stringify(a));
const out = a[a.indexOf("-output") + 1]; const files = a.slice(2, a.indexOf("-version"));
const oo = (f, sev) => ({ resourceType: "OperationOutcome", extension: [{ url: "http://hl7.org/fhir/StructureDefinition/operationoutcome-file", valueString: f }],
  issue: [{ severity: sev, code: "code-invalid", diagnostics: "The code 'F' is not valid in http://hl7.org/fhir/administrative-gender", expression: ["Patient.gender"] }] });
fs.writeFileSync(out, JSON.stringify(files.length === 1 ? oo(files[0], "error") : { resourceType: "Bundle", type: "collection", entry: files.map((f, i) => ({ resource: oo(f, i === 0 ? "error" : "warning") })) }));
`, { mode: 0o755 });
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  try {
    const one = validateWithJar(["p.json"], { jar, cwd: bin, igs: ["hl7.fhir.us.core#6.1.0"], tx: "n/a" });
    const args = JSON.parse(readFileSync(join(bin, "args.json"), "utf8")) as string[];
    assert.deepEqual(args.slice(0, 5), ["-jar", jar, "p.json", "-version", "4.0.1"]);
    assert.ok(args.join(" ").includes("-ig hl7.fhir.us.core#6.1.0") && args.join(" ").includes("-tx n/a"));
    assert.equal(one.length, 1);
    assert.equal(one[0].expression, "p.json Patient.gender");
    const two = validateWithJar(["a.json", "b.json"], { jar, cwd: bin });
    assert.deepEqual(two.map((i) => i.expression), ["a.json Patient.gender"], "warnings do not fail");
    assert.match(validateWithJar(["a.json"], { jar: join(bin, "missing.jar"), cwd: bin })[0].diagnostics, /not found/);
  } finally {
    process.env.PATH = PATH;
  }
});

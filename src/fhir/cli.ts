import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { validateWithJar, validateWithServer } from "./external.js";
import { isFhirCandidate, validateFhirText, type FhirIssue } from "./validate.js";

export interface ValidateCliOptions { server?: string; jar?: string; profile?: string; igs?: string[]; tx?: string; json?: boolean }

/** `agenticrig validate-fhir`: same layers as the fhir-r4 sensor, on files named by a person. */
export async function validateFhirFiles(files: string[], o: ValidateCliOptions): Promise<number> {
  if (!files.length) { console.error("Name at least one FHIR JSON file."); return 2; }
  const all: (FhirIssue & { file: string })[] = [];
  const checked: string[] = [];
  for (const f of files) {
    if (!existsSync(f)) { all.push({ file: f, severity: "error", code: "not-found", rule: "FHIR-IO", expression: "", diagnostics: "File not found." }); continue; }
    const text = readFileSync(f, "utf8");
    if (!isFhirCandidate(f, text)) {
      all.push({ file: f, severity: "warning", code: "not-supported", rule: "FHIR-IO", expression: "", diagnostics: "Not a .json/.ndjson file with a resourceType; skipped." });
      continue;
    }
    checked.push(f);
    const local = validateFhirText(text, f);
    all.push(...local.map((i) => ({ ...i, file: f })));
    if (o.server && !local.some((i) => i.severity === "error") && !/\.ndjson$/i.test(f)) {
      all.push(...(await validateWithServer(JSON.parse(text), f, { base: o.server, profile: o.profile })).map((i) => ({ ...i, file: f })));
    }
  }
  if (o.jar && checked.length) all.push(...validateWithJar(checked.map((f) => resolve(f)), { jar: o.jar, cwd: process.cwd(), igs: o.igs, tx: o.tx }).map((i) => ({ ...i, file: "" })));

  const errors = all.filter((i) => i.severity === "error").length;
  if (o.json) {
    const issue = all.length
      ? all.map((i) => ({
          severity: i.severity, code: i.code,
          diagnostics: `${i.file ? `${i.file}: ` : ""}[${i.rule}] ${i.diagnostics}`,
          ...(i.expression && !i.expression.includes(" ") ? { expression: [i.expression] } : {}),
        }))
      : [{ severity: "information", code: "informational", diagnostics: `All OK: ${checked.length} file(s) checked.` }];
    console.log(JSON.stringify({ resourceType: "OperationOutcome", issue }, null, 2));
  } else {
    for (const i of all) console.log(`${i.severity.toUpperCase().padEnd(7)} [${i.rule}] ${i.file} ${i.expression}: ${i.diagnostics}`);
    const layers = ["built-in R4 checks", o.server && `$validate at ${o.server}`, o.jar && "official HL7 validator"].filter(Boolean).join(" + ");
    console.log(`\n${checked.length} file(s) checked with ${layers}: ${errors} error(s), ${all.length - errors} warning(s).`);
  }
  return errors ? 1 : 0;
}

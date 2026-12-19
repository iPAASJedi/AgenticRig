import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FhirIssue } from "./validate.js";

type OO = { resourceType?: string; issue?: { severity?: string; code?: string; diagnostics?: string; details?: { text?: string }; expression?: string[]; location?: string[] }[] };
type Entry = { resource?: OO & { extension?: { url?: string; valueString?: string }[] } };

/** Error and fatal issues from an OperationOutcome, as FhirIssues. */
export function outcomeErrors(oo: OO, file: string, rule: string): FhirIssue[] {
  return (oo.issue ?? [])
    .filter((i) => i.severity === "error" || i.severity === "fatal")
    .map((i) => ({
      severity: "error" as const, code: i.code ?? "unknown", rule,
      expression: `${file} ${(i.expression ?? i.location ?? []).join(", ")}`.trim(),
      diagnostics: i.diagnostics ?? i.details?.text ?? "error",
    }));
}

export interface ServerOptions { base: string; profile?: string; mode?: "create" | "update" | "delete"; fetchImpl?: typeof fetch; timeoutMs?: number }

/**
 * FHIR R4 $validate: POST [base]/[type]/$validate with a Parameters resource. The server answers
 * 200 with an OperationOutcome whether or not the resource is valid; a 4xx/5xx means validation
 * could not be performed, so validity is unknown and the sensor fails safe.
 */
export async function validateWithServer(resource: { resourceType: string; id?: string }, file: string, o: ServerOptions): Promise<FhirIssue[]> {
  const base = o.base.replace(/\/+$/, "");
  const instance = o.mode === "update" || o.mode === "delete";
  const url = instance && resource.id ? `${base}/${resource.resourceType}/${resource.id}/$validate` : `${base}/${resource.resourceType}/$validate`;
  const parameter: Record<string, unknown>[] = [{ name: "resource", resource }];
  if (o.mode) parameter.push({ name: "mode", valueCode: o.mode });
  if (o.profile) parameter.push({ name: "profile", valueUri: o.profile });
  try {
    const res = await (o.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { "Content-Type": "application/fhir+json", Accept: "application/fhir+json" },
      body: JSON.stringify({ resourceType: "Parameters", parameter }),
      signal: AbortSignal.timeout(o.timeoutMs ?? 30000),
    });
    if (!res.ok) return [{ severity: "error", code: "exception", rule: "FHIR-VAL-SERVER", expression: file, diagnostics: `$validate could not be performed (HTTP ${res.status}); validity is unknown.` }];
    return outcomeErrors((await res.json()) as OO, file, "FHIR-VAL-SERVER");
  } catch (e) {
    return [{ severity: "error", code: "exception", rule: "FHIR-VAL-SERVER", expression: file, diagnostics: `$validate request failed (${(e as Error).message}); validity is unknown.` }];
  }
}

export interface JarOptions { jar: string; igs?: string[]; tx?: string; cwd: string; timeoutSec?: number }

/**
 * The official HL7 validator (validator_cli.jar from hapifhir/org.hl7.fhir.core). It checks
 * structure, cardinality, terminology bindings, invariants and profiles. Needs Java 11+.
 */
export function validateWithJar(files: string[], o: JarOptions): FhirIssue[] {
  if (!existsSync(o.jar)) return [{ severity: "error", code: "exception", rule: "FHIR-VAL-JAR", expression: o.jar, diagnostics: "Validator jar not found. Run packs/hls/scripts/install-fhir-validator.sh or unset FHIR_VALIDATOR_JAR." }];
  const tmpDir = mkdtempSync(join(tmpdir(), "fhirval-"));
  const outFile = join(tmpDir, "outcome.json");
  try {
    const args = ["-jar", o.jar, ...files, "-version", "4.0.1", "-output", outFile, ...(o.igs ?? []).flatMap((ig) => ["-ig", ig]), ...(o.tx ? ["-tx", o.tx] : [])];
    const r = spawnSync("java", args, { cwd: o.cwd, encoding: "utf8", timeout: (o.timeoutSec ?? 600) * 1000, maxBuffer: 50 * 1024 * 1024 });
    if (r.error) return [{ severity: "error", code: "exception", rule: "FHIR-VAL-JAR", expression: "java", diagnostics: `Could not run the validator: ${r.error.message}. Is Java 11+ installed?` }];
    if (!existsSync(outFile)) return [{ severity: "error", code: "exception", rule: "FHIR-VAL-JAR", expression: "validator", diagnostics: `Validator produced no output (exit ${r.status}): ${(r.stderr || r.stdout).slice(-1500)}` }];
    const out = JSON.parse(readFileSync(outFile, "utf8")) as OO & { entry?: Entry[] };
    if (out.resourceType === "OperationOutcome") return outcomeErrors(out, files.length === 1 ? files[0] : "", "FHIR-VAL-JAR");
    // Several files: a Bundle of OperationOutcomes, each tagged with the file it describes.
    const fileOf = (e: Entry, i: number) => e.resource?.extension?.find((x) => x.url?.endsWith("operationoutcome-file"))?.valueString ?? files[i] ?? "";
    return (out.entry ?? []).flatMap((e, i) => outcomeErrors(e.resource ?? {}, fileOf(e, i), "FHIR-VAL-JAR"));
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

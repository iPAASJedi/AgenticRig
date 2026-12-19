import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { validateFhirFiles } from "./fhir/cli.js";
import { validateWithJar, validateWithServer } from "./fhir/external.js";
import { errorsOnly, formatFhirIssues, isFhirCandidate, newIssues, validateFhirText } from "./fhir/validate.js";

interface PackSensorContext {
  cwd: string;
  issueKey: string;
  baseRef: string;
  changedFiles: { path: string; status: string }[];
  readAtBase: (path: string) => string;
}

interface DoctorReporter {
  ok: (msg: string) => void;
  warn: (msg: string) => void;
  fail: (msg: string) => void;
}

/**
 * FHIR R4 sensor runner for the HLS vertical pack.
 * 1. Built-in checks (always): only problems the change introduced count.
 * 2. FHIR_VALIDATE_URL set: the server's $validate on each changed resource.
 * 3. FHIR_VALIDATOR_JAR set: the official HL7 validator, with terminology and profiles.
 */
async function runFhirSensor(options: Record<string, unknown>, ctx: PackSensorContext): Promise<string[]> {
  const files = ctx.changedFiles
    .filter((f) => f.status !== "D" && !f.path.startsWith(".agenticrig/") && /\.(json|ndjson)$/i.test(f.path))
    .map((f) => ({ ...f, text: readFileSync(join(ctx.cwd, f.path), "utf8") }))
    .filter((f) => isFhirCandidate(f.path, f.text));
  if (!files.length) return [];
  const problems: string[] = [];
  for (const f of files) {
    const found = f.status === "U" || f.status === "A"
      ? (() => { const e = errorsOnly(validateFhirText(f.text, f.path)); return e.length ? formatFhirIssues(e, f.path) : ""; })()
      : newIssues(ctx.readAtBase(f.path), f.text, f.path);
    if (found) problems.push(found);
  }
  if (problems.length) return problems;

  const profile = typeof options.profile === "string" ? options.profile : undefined;
  const igs = Array.isArray(options.igs) ? options.igs.map(String) : undefined;
  const server = process.env.FHIR_VALIDATE_URL;
  if (server) {
    for (const f of files) {
      if (/\.ndjson$/i.test(f.path)) continue;
      const issues = await validateWithServer(JSON.parse(f.text), f.path, { base: server, profile });
      if (issues.length) problems.push(formatFhirIssues(issues, f.path));
    }
  }
  const jar = process.env.FHIR_VALIDATOR_JAR;
  if (jar) {
    const issues = validateWithJar(files.map((f) => f.path), { jar, cwd: ctx.cwd, igs, tx: process.env.FHIR_TX });
    if (issues.length) problems.push(formatFhirIssues(issues, "", 25));
  }
  return problems;
}

const hlsPlugin = {
  contentValidators: [
    {
      id: "fhir-r4",
      label: "FHIR R4 validation",
      category: "FHIR validation on write",
      description: "FHIR JSON is validated before it is written and after each stage",
      validateDiff(before: string, after: string, filePath: string): string {
        const found = newIssues(before, after, filePath);
        if (!found) return "";
        return `Write blocked: the file would not be valid FHIR R4 JSON.\n${found}\nFix these and write the file again. Existing problems in the file are not counted; only new ones block.`;
      },
    },
  ],
  sensors: [
    {
      name: "fhir-r4",
      label: "FHIR R4 validation",
      description: "FHIR JSON is validated before it is written and after each stage",
      run: runFhirSensor,
    },
  ],
  doctor(env: NodeJS.ProcessEnv, report: DoctorReporter) {
    report.ok("FHIR R4: built-in checks on (pre-write guard and fhir-r4 sensor)");
    if (env.FHIR_VALIDATE_URL) report.ok(`FHIR R4: $validate against ${env.FHIR_VALIDATE_URL}`);
    if (env.FHIR_VALIDATOR_JAR) {
      if (!existsSync(env.FHIR_VALIDATOR_JAR)) {
        report.fail(`FHIR_VALIDATOR_JAR not found: ${env.FHIR_VALIDATOR_JAR} (run packs/hls/scripts/install-fhir-validator.sh)`);
      } else if (spawnSync("java", ["-version"]).status !== 0) {
        report.fail("FHIR_VALIDATOR_JAR is set but Java is not installed (needs Java 11+)");
      } else {
        report.ok(`FHIR R4: official validator ${env.FHIR_VALIDATOR_JAR}${env.FHIR_TX ? ` (terminology ${env.FHIR_TX})` : ""}`);
      }
    }
    if (!env.FHIR_VALIDATE_URL && !env.FHIR_VALIDATOR_JAR) {
      report.warn("FHIR R4: no terminology or profile validation; set FHIR_VALIDATOR_JAR or FHIR_VALIDATE_URL for full checks");
    }
  },
  commands: [
    {
      name: "validate-fhir",
      summary: "FHIR R4 checks; --json prints an OperationOutcome",
      usage: "agenticrig pack hls validate-fhir <file...> [--server <base>] [--jar <validator_cli.jar>] [--profile <url>] [--ig <pkg#ver>] [--json]",
      async run(args: string[], flags: Record<string, string | boolean | string[] | undefined>): Promise<number> {
        return validateFhirFiles(args, {
          server: (typeof flags.server === "string" ? flags.server : undefined) ?? process.env.FHIR_VALIDATE_URL,
          jar: (typeof flags.jar === "string" ? flags.jar : undefined) ?? process.env.FHIR_VALIDATOR_JAR,
          profile: typeof flags.profile === "string" ? flags.profile : undefined,
          igs: Array.isArray(flags.ig) ? flags.ig : undefined,
          tx: process.env.FHIR_TX,
          json: !!flags.json,
        });
      },
    },
  ],
};

export default hlsPlugin;

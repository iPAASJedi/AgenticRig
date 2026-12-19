import { CODES, FORMATS, R4_RESOURCE_TYPES } from "./r4.js";

/**
 * Built-in FHIR R4 checks. Fast, offline and deterministic, so they can run before every
 * write. They cover the R4 JSON rules and the structure, cardinality and required codes of
 * the resources a delivery team touches most. Full validation (every profile, terminology
 * and invariant) is the official validator's job: see validateWithJar / validateWithServer.
 */

export interface FhirIssue {
  severity: "error" | "warning";
  /** OperationOutcome issue-type code: structure, required, value, code-invalid, invariant, duplicate, not-supported, incomplete. */
  code: string;
  /** Location in FHIRPath style, e.g. Bundle.entry[1].resource.status */
  expression: string;
  diagnostics: string;
  /** AgenticRig check id, listed in packs/hls/fhir/checks.yaml */
  rule: string;
}

const MAX_ISSUES = 200;
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

class Collector {
  issues: FhirIssue[] = [];
  add(rule: string, severity: FhirIssue["severity"], code: string, expression: string, diagnostics: string) {
    if (this.issues.length === MAX_ISSUES) {
      this.issues.push({ severity: "warning", code: "incomplete", expression: "", diagnostics: `Stopped after ${MAX_ISSUES} issues; results are incomplete.`, rule: "FHIR-CAP" });
    }
    if (this.issues.length > MAX_ISSUES) return;
    this.issues.push({ severity, code, expression, diagnostics, rule });
  }
}

/** Property names SHALL be unique (R4 JSON). JSON.parse silently keeps the last one, so scan the text. */
export function duplicateKeys(text: string): string[] {
  const dups: string[] = [];
  const stack: (Set<string> | null)[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1, s = "";
      while (j < text.length && text[j] !== '"') { if (text[j] === "\\") { s += text[j + 1]; j += 2; } else { s += text[j]; j++; } }
      let k = j + 1;
      while (k < text.length && /\s/.test(text[k])) k++;
      const top = stack[stack.length - 1];
      if (text[k] === ":" && top) { if (top.has(s)) dups.push(s); else top.add(s); }
      i = j + 1;
      continue;
    }
    if (c === "{") stack.push(new Set());
    else if (c === "[") stack.push(null);
    else if (c === "}" || c === "]") stack.pop();
    i++;
  }
  return dups;
}

/** R4 JSON rules that apply to every property: no nulls, no empty strings, objects or arrays. */
function jsonRules(v: unknown, path: string, out: Collector, inArray = false): void {
  if (v === null) {
    if (!inArray) out.add("FHIR-JSON-003", "error", "structure", path, "Properties never have null values (nulls are only allowed as placeholders inside arrays).");
    return;
  }
  if (typeof v === "string") {
    if (v.length === 0) out.add("FHIR-JSON-005", "error", "value", path, "String property values can never be empty; omit the property instead.");
    return;
  }
  if (Array.isArray(v)) {
    if (v.length === 0) out.add("FHIR-JSON-004", "error", "structure", path, "Arrays are never empty; omit the property instead.");
    v.forEach((x, i) => jsonRules(x, `${path}[${i}]`, out, true));
    return;
  }
  if (isObj(v)) {
    const keys = Object.keys(v);
    if (keys.length === 0) out.add("FHIR-JSON-004", "error", "structure", path, "Objects are never empty; omit the property instead.");
    for (const k of keys) jsonRules(v[k], path ? `${path}.${k}` : k, out);
  }
}

const required = (o: Obj, key: string, path: string, out: Collector) => {
  if (o[key] === undefined) { out.add("FHIR-CARD-001", "error", "required", `${path}.${key}`, `${path}.${key} is required (minimum cardinality 1).`); return false; }
  return true;
};

const inCodes = (o: Obj, key: string, codes: string[], path: string, out: Collector, rule: string) => {
  const v = o[key];
  if (v === undefined) return;
  if (typeof v !== "string" || !codes.includes(v)) out.add(rule, "error", "code-invalid", `${path}.${key}`, `${path}.${key} must be one of: ${codes.join(", ")} (required binding). Got ${JSON.stringify(v)}.`);
};

const arrayOfObjects = (o: Obj, key: string, path: string, out: Collector): Obj[] => {
  const v = o[key];
  if (v === undefined || v === null) return []; // null is reported by the JSON rules
  if (!Array.isArray(v)) { out.add("FHIR-STRUCT-002", "error", "structure", `${path}.${key}`, `${path}.${key} repeats, so it must be a JSON array even with one item.`); return []; }
  return v.filter((x, i) => {
    if (!isObj(x)) { out.add("FHIR-STRUCT-003", "error", "structure", `${path}.${key}[${i}]`, "Each item must be an object."); return false; }
    return true;
  }) as Obj[];
};

function codeableConcept(v: unknown, path: string, out: Collector): void {
  if (!isObj(v)) { out.add("FHIR-TYPE-001", "error", "structure", path, `${path} must be a CodeableConcept object.`); return; }
  if (v.text !== undefined && typeof v.text !== "string") out.add("FHIR-TYPE-001", "error", "structure", `${path}.text`, "CodeableConcept.text must be a string.");
  arrayOfObjects(v, "coding", path, out).forEach((c, i) => coding(c, `${path}.coding[${i}]`, out));
}

function coding(c: Obj, path: string, out: Collector): void {
  if (c.system !== undefined && (typeof c.system !== "string" || /\s/.test(c.system))) out.add("FHIR-TYPE-002", "error", "value", `${path}.system`, "Coding.system must be a URI with no whitespace.");
  if (c.code !== undefined && (typeof c.code !== "string" || c.code !== c.code.trim())) out.add("FHIR-TYPE-002", "error", "value", `${path}.code`, "Coding.code must be a string with no leading or trailing whitespace.");
  if (c.display !== undefined && typeof c.display !== "string") out.add("FHIR-TYPE-002", "error", "value", `${path}.display`, "Coding.display must be a string.");
}

const CHOICE_PREFIXES = ["value", "effective", "deceased", "multipleBirth", "onset", "abatement", "occurrence", "performed"];

/** Datatype checks applied to every object, by property name. */
function datatypes(v: unknown, path: string, out: Collector): void {
  if (Array.isArray(v)) { v.forEach((x, i) => datatypes(x, `${path}[${i}]`, out)); return; }
  if (!isObj(v)) return;
  for (const p of CHOICE_PREFIXES) {
    const set = Object.keys(v).filter((k) => k.startsWith(p) && /^[A-Z]/.test(k.slice(p.length)) && k !== "valueSet");
    if (set.length > 1) out.add("FHIR-CHOICE-001", "error", "structure", `${path}.${p}[x]`, `Only one ${p}[x] is allowed; found ${set.join(", ")}.`);
  }
  for (const [k, x] of Object.entries(v)) {
    const p = `${path}.${k}`;
    if (k === "reference" && x !== undefined && (typeof x !== "string" || !FORMATS.reference.test(x))) out.add("FHIR-TYPE-003", "error", "value", p, `Reference.reference must be a literal reference (Type/id, absolute URL, urn:uuid: or #contained). Got ${JSON.stringify(x)}.`);
    else if (k === "coding") { /* checked inside CodeableConcept */ }
    else if (k === "birthDate" && typeof x === "string" && !FORMATS.date.test(x)) out.add("FHIR-TYPE-004", "error", "value", p, `birthDate must be a FHIR date (YYYY, YYYY-MM or YYYY-MM-DD). Got ${JSON.stringify(x)}.`);
    else if (k.endsWith("DateTime") && typeof x === "string" && !FORMATS.dateTime.test(x)) out.add("FHIR-TYPE-004", "error", "value", p, `${k} must be a FHIR dateTime; a time needs seconds and a timezone. Got ${JSON.stringify(x)}.`);
    else if ((k === "lastUpdated" || k === "issued" || k.endsWith("Instant")) && typeof x === "string" && !FORMATS.instant.test(x)) out.add("FHIR-TYPE-004", "error", "value", p, `${k} must be a FHIR instant (full date, time with seconds and timezone). Got ${JSON.stringify(x)}.`);
    else if (k.endsWith("Boolean") && x !== undefined && typeof x !== "boolean") out.add("FHIR-JSON-006", "error", "value", p, `${k} must be a JSON boolean, not ${typeof x}.`);
    else if (k === "valueQuantity" && isObj(x) && x.value !== undefined && typeof x.value !== "number") out.add("FHIR-TYPE-005", "error", "value", `${p}.value`, "Quantity.value must be a JSON number.");
    datatypes(x, p, out);
  }
}

function patient(r: Obj, path: string, out: Collector) {
  if (r.active !== undefined && typeof r.active !== "boolean") out.add("FHIR-PAT-001", "error", "value", `${path}.active`, "Patient.active must be a JSON boolean.");
  inCodes(r, "gender", CODES.administrativeGender, path, out, "FHIR-PAT-002");
  arrayOfObjects(r, "name", path, out);
  arrayOfObjects(r, "identifier", path, out);
  arrayOfObjects(r, "telecom", path, out);
  arrayOfObjects(r, "address", path, out);
}

function observation(r: Obj, path: string, out: Collector) {
  if (required(r, "status", path, out)) inCodes(r, "status", CODES.observationStatus, path, out, "FHIR-OBS-001");
  if (required(r, "code", path, out)) codeableConcept(r.code, `${path}.code`, out);
  arrayOfObjects(r, "category", path, out).forEach((c, i) => codeableConcept(c, `${path}.category[${i}]`, out));
  arrayOfObjects(r, "component", path, out).forEach((c, i) => { if (required(c, "code", `${path}.component[${i}]`, out)) codeableConcept(c.code, `${path}.component[${i}].code`, out); });
}

function bundle(r: Obj, path: string, out: Collector) {
  if (!required(r, "type", path, out)) return;
  inCodes(r, "type", CODES.bundleType, path, out, "FHIR-BDL-001");
  const type = r.type as string;
  if (r.total !== undefined && type !== "searchset" && type !== "history") out.add("FHIR-BDL-002", "error", "invariant", `${path}.total`, "bdl-1: total only when a search or history.");
  arrayOfObjects(r, "entry", path, out).forEach((e, i) => {
    const ep = `${path}.entry[${i}]`;
    if (e.fullUrl !== undefined && typeof e.fullUrl !== "string") out.add("FHIR-BDL-003", "error", "value", `${ep}.fullUrl`, "Bundle.entry.fullUrl must be a string (an absolute URI).");
    if ((type === "transaction" || type === "batch") && !isObj(e.request)) out.add("FHIR-BDL-004", "error", "invariant", `${ep}.request`, "bdl-3: each entry of a batch or transaction needs request (method and url).");
    if (isObj(e.request)) {
      inCodes(e.request, "method", CODES.httpVerb, `${ep}.request`, out, "FHIR-BDL-004");
      required(e.request, "method", `${ep}.request`, out);
      required(e.request, "url", `${ep}.request`, out);
    }
    if ((type === "transaction-response" || type === "batch-response") && !isObj(e.response)) out.add("FHIR-BDL-005", "error", "invariant", `${ep}.response`, "bdl-4: each entry of a batch-response or transaction-response needs response.");
    if (e.resource !== undefined) resource(e.resource, `${ep}.resource`, out);
  });
}

function operationOutcome(r: Obj, path: string, out: Collector) {
  if (!Array.isArray(r.issue) || r.issue.length === 0) { out.add("FHIR-OO-001", "error", "required", `${path}.issue`, "OperationOutcome.issue is required and must be a non-empty array."); return; }
  arrayOfObjects(r, "issue", path, out).forEach((x, i) => {
    const ip = `${path}.issue[${i}]`;
    if (required(x, "severity", ip, out)) inCodes(x, "severity", CODES.issueSeverity, ip, out, "FHIR-OO-002");
    if (required(x, "code", ip, out) && typeof x.code !== "string") out.add("FHIR-OO-002", "error", "value", `${ip}.code`, "issue.code must be a code (string).");
    if (x.diagnostics !== undefined && typeof x.diagnostics !== "string") out.add("FHIR-OO-003", "error", "value", `${ip}.diagnostics`, "issue.diagnostics must be a string.");
    if (x.details !== undefined) codeableConcept(x.details, `${ip}.details`, out);
  });
}

function consent(r: Obj, path: string, out: Collector) {
  if (required(r, "status", path, out)) inCodes(r, "status", CODES.consentStatus, path, out, "FHIR-CON-001");
  if (required(r, "scope", path, out)) codeableConcept(r.scope, `${path}.scope`, out);
  if (!Array.isArray(r.category) || r.category.length === 0) out.add("FHIR-CARD-001", "error", "required", `${path}.category`, "Consent.category is required (1..*).");
  else arrayOfObjects(r, "category", path, out).forEach((c, i) => codeableConcept(c, `${path}.category[${i}]`, out));
}

const SPECIFIC: Record<string, (r: Obj, path: string, out: Collector) => void> = {
  Patient: patient, Observation: observation, Bundle: bundle, OperationOutcome: operationOutcome, Consent: consent,
};

function resource(v: unknown, path: string, out: Collector): void {
  if (!isObj(v)) { out.add("FHIR-RES-001", "error", "structure", path, "A resource must be a JSON object."); return; }
  const rt = v.resourceType;
  if (typeof rt !== "string") { out.add("FHIR-RES-001", "error", "structure", `${path}.resourceType`, "Every resource needs a resourceType property (a string)."); return; }
  const p = path || rt;
  if (!R4_RESOURCE_TYPES.has(rt)) out.add("FHIR-RES-002", "warning", "not-supported", `${p}.resourceType`, `"${rt}" is not an R4 resource type; it was not checked further.`);
  if (v.id !== undefined && (typeof v.id !== "string" || !FORMATS.id.test(v.id))) out.add("FHIR-RES-003", "error", "value", `${p}.id`, "id must be 1-64 characters of A-Z, a-z, 0-9, '-' and '.'.");
  if (isObj(v.meta) && v.meta.profile !== undefined) {
    const prof = v.meta.profile;
    if (!Array.isArray(prof) || prof.some((x) => typeof x !== "string" || /\s/.test(x))) out.add("FHIR-RES-004", "error", "structure", `${p}.meta.profile`, "meta.profile must be an array of canonical URLs.");
  }
  arrayOfObjects(v, "contained", p, out).forEach((c, i) => resource(c, `${p}.contained[${i}]`, out));
  if (R4_RESOURCE_TYPES.has(rt)) SPECIFIC[rt]?.(v, p, out);
}

/** True when a file looks like FHIR JSON that these checks should look at. */
export const isFhirCandidate = (path: string, text: string) => /\.(json|ndjson)$/i.test(path) && /"resourceType"\s*:/.test(text);

/** Validate the text of one .json or .ndjson file. Returns [] for files that are not FHIR. */
export function validateFhirText(text: string, path = ""): FhirIssue[] {
  if (!isFhirCandidate(path || "x.json", text)) return [];
  const out = new Collector();
  const docs = /\.ndjson$/i.test(path) ? text.split("\n").map((l) => l.trim()).filter(Boolean) : [text];
  docs.forEach((doc, n) => {
    const where = docs.length > 1 ? `line ${n + 1}: ` : "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(doc);
    } catch (e) {
      out.add("FHIR-JSON-001", "error", "structure", where, `Not valid JSON (comments are not allowed in FHIR JSON): ${(e as Error).message}`);
      return;
    }
    for (const d of duplicateKeys(doc)) out.add("FHIR-JSON-002", "error", "duplicate", `${where}${d}`, `Property "${d}" appears twice in the same object; property names SHALL be unique.`);
    const before = out.issues.length;
    const root = isObj(parsed) && typeof parsed.resourceType === "string" ? parsed.resourceType : "";
    jsonRules(parsed, root, out);
    resource(parsed, "", out);
    datatypes(parsed, root, out);
    if (where) out.issues.slice(before).forEach((i) => (i.expression = where + i.expression));
  });
  return out.issues;
}

export const errorsOnly = (issues: FhirIssue[]) => issues.filter((i) => i.severity === "error");

/** Verbose-on-failure text for agents and reviewers. */
export function formatFhirIssues(issues: FhirIssue[], file: string, max = 15): string {
  const lines = issues.slice(0, max).map((i) => `[${i.rule} ${i.severity}] ${file} ${i.expression}: ${i.diagnostics}`);
  if (issues.length > max) lines.push(`... and ${issues.length - max} more`);
  return lines.join("\n");
}

const issueKey = (i: FhirIssue) => `${i.rule}|${i.expression.replace(/\[\d+\]/g, "[]")}`;

/**
 * Errors in `after` that `before` did not already have, formatted for an agent; "" when there
 * are none. Agents are held to "do not make it worse", so a file that already had problems
 * can still be edited. Array indexes are ignored when matching, so inserting an entry does not
 * make every later existing problem look new.
 */
export function newIssues(before: string, after: string, file: string): string {
  const old = new Map<string, number>();
  for (const i of errorsOnly(validateFhirText(before, file))) old.set(issueKey(i), (old.get(issueKey(i)) ?? 0) + 1);
  const fresh = errorsOnly(validateFhirText(after, file)).filter((i) => {
    const n = old.get(issueKey(i)) ?? 0;
    if (n > 0) { old.set(issueKey(i), n - 1); return false; }
    return true;
  });
  return fresh.length ? formatFhirIssues(fresh, file) : "";
}

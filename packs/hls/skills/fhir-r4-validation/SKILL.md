---
name: fhir-r4-validation
description: Rules for writing FHIR R4 (4.0.1) JSON resources, fixtures and API payloads so they pass validation. Use whenever code, tests or data create, change or return FHIR resources, Bundles or OperationOutcomes, or call $validate.
---

# FHIR R4 validation

Every `.json` or `.ndjson` file you write that contains `"resourceType"` is checked before the write happens. A write that adds a validation error is blocked and the error is sent back to you. Problems the file already had do not block you, but do not add new ones. The same checks run on changed files when the stage ends. The check list, with sources, is in the pack's `fhir/checks.yaml`.

## JSON rules (hl7.org/fhir/R4/json.html)

- Every resource has `resourceType`. Property names are unique within an object.
- Never write `null`, `""`, `{}` or `[]`. Leave the property out instead. (`null` is allowed only as a placeholder inside a primitive array that has extensions.)
- Elements that can repeat (`name`, `identifier`, `telecom`, `address`, `category`, `coding`, `entry`, `issue`, ...) are always arrays, even with one item.
- Booleans are `true`/`false`, numbers are JSON numbers: `"active": true`, `"value": 72`, never `"true"` or `"72"`.
- Extensions on a primitive go in the underscore property: `"birthDate": "1984-03-12", "_birthDate": { "extension": [...] }`.
- No comments: FHIR JSON is plain JSON.
- A choice element takes one type only: `valueQuantity` or `valueString`, never both.

## Datatypes

- `id`: 1 to 64 characters of `A-Z a-z 0-9 - .` (no spaces, no underscores).
- `date`: `YYYY`, `YYYY-MM` or `YYYY-MM-DD`. `dateTime` with a time needs seconds and a timezone: `2026-11-02T09:30:00Z`. `instant` always needs both.
- `Reference.reference`: `Patient/123`, an absolute URL, `urn:uuid:...` inside a Bundle, or `#id` for contained resources.
- `Coding.system` is the code system URI (`http://loinc.org`, `http://snomed.info/sct`, `http://unitsofmeasure.org`). These `http://` URIs are identifiers, not endpoints; the HIPAA transport sensor allows them.

## Resources you will meet most

| Resource | Must have | Required codes |
| --- | --- | --- |
| Patient | nothing, but `gender` and `active` must be valid if present | gender: male, female, other, unknown |
| Observation | `status`, `code` | status: registered, preliminary, final, amended, corrected, cancelled, entered-in-error, unknown |
| Bundle | `type`; batch/transaction entries need `request.method` and `request.url`; `total` only for searchset/history | type: document, message, transaction, transaction-response, batch, batch-response, history, searchset, collection |
| OperationOutcome | at least one `issue`, each with `severity` and `code` | severity: fatal, error, warning, information |
| Consent | `status`, `scope`, `category` | status: draft, proposed, active, rejected, inactive, entered-in-error |

## $validate (hl7.org/fhir/R4/resource-operation-validate.html)

When the code you write calls or implements `$validate`:

- Type level: `POST [base]/[type]/$validate`. Instance level: `POST [base]/[type]/[id]/$validate`. Body: a `Parameters` resource with `resource`, optional `mode` (`create`, `update`, `delete`; update and delete are instance-level only) and optional `profile`.
- The server answers **200 with an OperationOutcome whether or not the resource is valid**. Read the issues: any `error` or `fatal` means invalid.
- A 4xx or 5xx means validation **could not be performed**. Treat that as "validity unknown", never as valid.
- Servers usually validate only against profiles they have loaded.
- An API you build that returns errors should return an `OperationOutcome` with a specific `issue.code` and `expression`, and must not echo PHI in `diagnostics`.

## Layers and their limits

1. Built-in checks: structure, cardinality, required codes and a few invariants. Always on, offline.
2. `FHIR_VALIDATE_URL`: a FHIR server's `$validate`. The whole resource is sent, so only to a server the organisation controls.
3. `FHIR_VALIDATOR_JAR`: the official HL7 validator, which adds terminology, invariants and profiles such as US Core. Its default terminology server is the public tx.fhir.org; with anything that is not synthetic, use `FHIR_TX=n/a` or a private server.

The built-in layer does not check terminology (whether a LOINC or SNOMED code exists), profiles, slicing or most invariants. If the work targets a profile (US Core, an IG), say so in the design and make sure layer 3 runs in CI with that IG.

## Test data

Fixtures are synthetic: `SYN-` identifiers, `example.org` systems for local identifiers, no real names with real dates of birth. See `phi-handling`.

# HLS pack: healthcare and life sciences

Enable it in a project's `agenticrig.config.yaml`:

```yaml
packs:
  - packs/core
  - packs/hls
```

The pack turns HIPAA rules (45 CFR Parts 160 and 164) and FHIR R4 validation rules into things the harness enforces, plus guidance every agent loads. The HIPAA citation map is in [`hipaa/controls.yaml`](hipaa/controls.yaml); the FHIR check map is in [`fhir/checks.yaml`](fhir/checks.yaml).

## HIPAA

| Layer | What the pack adds | HIPAA basis |
| --- | --- | --- |
| Guards (before a write) | `hipaa-identifiers`: SSN-shaped values and realistic medical record, plan, account, license or device numbers anywhere in code, tests or data | 164.514(b)(2) Safe Harbor |
| | `hipaa-contact-details-in-data`: real-looking emails and phone numbers in tests, fixtures and seed data | 164.514(b)(2)(i)(D)-(F) |
| | `hipaa-phi-in-logs`: log or print statements mentioning patient fields | 164.502(b) minimum necessary; 164.312(b) |
| | `hipaa-transmission-security`: plain `http://`, `ftp://`, `telnet://` outside localhost and test domains | 164.312(e) |
| | `hipaa-integrity-and-crypto`: disabled certificate checks, `createCipher`, MD5/SHA-1 password hashing, TLS 1.0/1.1 | 164.312(a)(2)(iv), (c), (e) |
| Protected paths | Agents cannot read or write `real-data/`, `phi/`, `prod-extracts/`, or HL7, X12/EDI and DICOM files | 164.502(b); 164.308 workforce access |
| Risk rules | Work labelled `phi`, `ephi`, `hipaa`, `patient-safety`, `consent`, `breach` or `de-identification`, or whose summary mentions PHI, consent, breach, disclosure, X12 or HL7, is **high risk**, so spec, design and release gates apply | 164.308(a)(1) risk management |
| Skills | `hipaa-technical-safeguards`, `hipaa-deidentification`, `hipaa-breach-response`, `phi-handling` | 164.312; 164.514; 164.400-414 |

The same sensors run again on every changed file when each stage finishes, so nothing slips through a path the pre-write guard did not see.

## FHIR R4

Any `.json` or `.ndjson` file containing `"resourceType"` is treated as FHIR R4 (4.0.1).

| Layer | What runs | When |
| --- | --- | --- |
| Guard (before a write) | Built-in checks on the whole file as it would be after the Write, Edit or MultiEdit. Only errors the write would add block it, so agents can still edit files that already had problems. | Every write, in every stage |
| Sensor `fhir-r4` | The same checks on every changed FHIR file, then `$validate` and the official validator if they are configured | End of the test and build stages (the pack adds it) |
| CLI | `agenticrig pack hls validate-fhir <file...> [--server URL] [--jar PATH] [--profile URL] [--ig pkg#ver] [--json]` | On demand; `--json` prints an OperationOutcome |
| Risk rule | Work labelled `fhir`, `interoperability` or `smart-on-fhir`, or whose summary mentions FHIR or US Core, is at least **medium risk** (spec gate) | Intake |
| Skill | `fhir-r4-validation` | Every agent session |

The built-in checks follow the R4 JSON rules, the aspects on R4's validation page and the basic check list from LM Consulting's FHIR R4 checks guide: well-formed JSON with unique keys; no nulls, empty strings, objects or arrays; repeating elements as arrays; one type per choice element; `id`, `date`, `dateTime`, `instant` and reference formats; and required elements and codes for Patient, Observation, Bundle (including invariants bdl-1, bdl-3 and bdl-4), OperationOutcome and Consent. Unknown resource types get a warning.

They do not check terminology, profiles, slicing or most FHIRPath invariants. For that, add one or both:

- **Official HL7 validator.** Run `packs/hls/scripts/install-fhir-validator.sh` (needs Java 11+), then set `FHIR_VALIDATOR_JAR` in `.env`. To validate against an implementation guide, list it on the sensor in the project config: `fhir-r4: { type: pack, name: fhir-r4, options: { igs: ["hl7.fhir.us.core#6.1.0"] } }`. Its default terminology server is the public tx.fhir.org; set `FHIR_TX=n/a` or point it at your own server for anything that is not synthetic.
- **A FHIR server's `$validate`.** Set `FHIR_VALIDATE_URL` to an R4 base URL (and `profile` on the sensor if needed). The server returns 200 with an OperationOutcome whether or not the resource is valid; `error` and `fatal` issues fail the sensor. A 4xx or 5xx means validation could not be performed, and the sensor fails rather than assume the resource is valid. The whole resource is sent, so use a server you control.

The HIPAA transport sensor allows `http://` namespace URIs such as `http://loinc.org` and `http://hl7.org/fhir/...`: in FHIR they are identifiers, not endpoints.

## Conventions the sensors recognise as synthetic

- Ids prefixed `SYN-` or `TEST-`
- Emails at `example.com`, `example.org` or a `.test` domain
- Phone numbers in the `555` exchange

If a sensor blocks something that really is synthetic, change the value to one of these forms rather than weakening the pattern.

## Regulatory status and limits

- The current Security Rule still distinguishes "required" from "addressable" specifications. HHS has proposed removing that distinction, with final action now expected no earlier than 2027. This pack treats every specification as required already: skipping one needs an ADR approved at a gate.
- Breach timelines are the regulatory maximums. A business associate agreement often sets shorter ones, and the shorter one applies.
- The pack supports compliance; it does not make a system compliant, and it is not legal advice. Administrative and physical safeguards (164.308, 164.310), BAAs and risk analysis stay with the organisation.

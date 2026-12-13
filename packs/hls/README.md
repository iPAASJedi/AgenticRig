# HLS pack: healthcare and life sciences

Enable it in a project's `agenticrig.config.yaml`:

```yaml
packs:
  - packs/core
  - packs/hls
```

The pack turns HIPAA rules (45 CFR Parts 160 and 164) into things the harness enforces, plus guidance every agent loads. The full mapping of each citation to its enforcement is in [`hipaa/controls.yaml`](hipaa/controls.yaml).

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

## Conventions the sensors recognise as synthetic

- Ids prefixed `SYN-` or `TEST-`
- Emails at `example.com`, `example.org` or a `.test` domain
- Phone numbers in the `555` exchange

If a sensor blocks something that really is synthetic, change the value to one of these forms rather than weakening the pattern.

## Regulatory status and limits

- The current Security Rule still distinguishes "required" from "addressable" specifications. HHS has proposed removing that distinction, with final action now expected no earlier than 2027. This pack treats every specification as required already: skipping one needs an ADR approved at a gate.
- Breach timelines are the regulatory maximums. A business associate agreement often sets shorter ones, and the shorter one applies.
- The pack supports compliance; it does not make a system compliant, and it is not legal advice. Administrative and physical safeguards (164.308, 164.310), BAAs and risk analysis stay with the organisation.

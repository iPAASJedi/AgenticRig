---
name: phi-handling
description: Everyday rules for code that touches protected health information (PHI). Use whenever code, tests or logs involve patients, members or clinical data. Points to the detailed HIPAA skills.
---

# Handling PHI

- Tests and fixtures use synthetic data only (for example Synthea-generated patients). Never paste real records. See `hipaa-deidentification`.
- Give synthetic identifiers a `SYN-` or `TEST-` prefix (`mrn: "SYN-000123"`), emails at `example.com`, and phone numbers in the `555` exchange. The sensors let those through and block realistic values.
- Never log names, dates of birth, record numbers, member ids, phone numbers, emails or diagnoses. Log a request id or record id instead. See `hipaa-technical-safeguards` (audit controls).
- Keep the minimum necessary: read and return only the fields the use case needs.
- Errors returned to callers must not echo PHI back.
- ePHI travels over TLS only, with certificate checks on.
- New data stores, exports or integrations carrying PHI are design decisions: record an ADR and flag it for the privacy owner.
- If you see what might be real PHI anywhere, stop and escalate. See `hipaa-breach-response`.
- If a block is a false positive, change the data to an obviously synthetic value rather than weakening the check.

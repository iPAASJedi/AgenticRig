---
name: phi-handling
description: Rules for code that touches protected health information (PHI). Use whenever code, tests or logs involve patients, members or clinical data.
---

# Handling PHI

- Tests and fixtures use synthetic data only (for example Synthea-generated patients). Never paste real records.
- Never log names, dates of birth, record numbers, member ids, addresses or diagnoses. Log a request id or a salted hash instead.
- Keep the minimum necessary: read and return only the fields the use case needs.
- Errors returned to callers must not echo PHI back.
- New data stores or exports of PHI are a design decision: record an ADR and flag it for the privacy owner.
- The harness blocks writes that look like PHI before they happen. If a block is a false positive, change the test data to an obviously synthetic value rather than weakening the check.

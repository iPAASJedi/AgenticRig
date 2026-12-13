---
name: traceability
description: Keep the chain requirement -> criterion -> test -> commit intact. Use when writing tests, naming them, or reviewing coverage.
---

# Traceability

The harness builds a traceability matrix from criterion ids. Keep it accurate:

- Put the criterion id in the test name or a comment on the test (`AC3: rejects expired tokens`).
- One criterion can have several tests; one test should cover one criterion where possible.
- A criterion is covered only if a test would fail when the behaviour breaks. A test that asserts nothing does not count.
- When you change a criterion, update its tests in the same run.

---
name: gherkin-criteria
description: Write testable acceptance criteria as numbered Gherkin scenarios (AC1, AC2...). Use when writing or reviewing a spec.
---

# Writing acceptance criteria

Each criterion is one scenario a test can check:

```gherkin
AC1: Successful request
  Given <a precondition stated with concrete values>
  When <one action>
  Then <one observable outcome>
```

Checklist:
- One behaviour per criterion. Split "and" in the Then line into two criteria.
- Concrete values, not adjectives ("returns 422 with field `email`", not "returns an error").
- Cover failure paths: invalid input, missing permission, dependency down, duplicates, limits.
- Every criterion gets an id that tests and the traceability matrix reuse.
- If you cannot write the Then line from the work item, it is an open question, not a criterion.

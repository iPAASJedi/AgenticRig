---
name: gherkin-criteria
description: Write and check acceptance criteria as numbered Gherkin scenarios (AC1, AC2, ...) with concrete values, failure paths and boundaries. Use when writing a spec or story criteria, or turning criteria into tests.
---

# Gherkin acceptance criteria

A criterion is one scenario that a test can pass or fail without anyone interpreting it.

```gherkin
AC3: Rejects a registration without a date of birth [FR-2]
  Given a registration request with no dateOfBirth
  When it is submitted
  Then the response is 422 with error "validation" and field "dateOfBirth"
  And no patient record is created
```

## Rules

- **One behaviour per criterion.** If the Then line has two unrelated outcomes, split it.
- **Concrete values** in Given and Then: status codes, error codes, messages, counts, limits, times. Never "correctly", "appropriately", "an error".
- **Observable outcomes only**: what a caller, user, data store or downstream system can see. No class names or implementation steps.
- **Ids are permanent.** `AC1`, `AC2`, ... are reused by tests, the traceability matrix and the pull request. Never renumber; add new ids after the last one. Use the `AC<n>` pattern only for real criteria.
- **Trace to requirements**: when a criterion delivers a planned requirement, end its title with the id in brackets: `[FR-2]`, `[NFR-1]`.
- **Scenario Outline** with an Examples table when one rule is checked with several values:

```gherkin
AC4: Quiet hours hold non-urgent notifications
  Given quiet hours from <start> to <end>
  When a non-urgent notification is due at <due>
  Then it is sent at <sent>
  Examples:
    | start | end   | due   | sent  |
    | 22:00 | 07:00 | 23:15 | 07:00 |
    | 22:00 | 07:00 | 21:59 | 21:59 |
```

## Coverage checklist

For each behaviour, ask which of these apply and write a criterion for each one that does:

| Kind | Examples |
| --- | --- |
| Happy path | The main success case |
| Business rules | Each rule and each exception to it |
| Invalid input | Missing, empty, wrong format, wrong type, too long |
| Boundaries | 0, 1, maximum, maximum + 1, first and last day, midnight, time zone change |
| Not found / duplicates | Unknown id, already exists, concurrent duplicate |
| Authorisation | Not signed in, signed in without permission, someone else's record |
| Dependencies | Downstream service slow, down or returning an error |
| Non-functional | Measurable limits from the NFRs (latency, size, no personal data in logs) |

## When you cannot write the Then line

The work item does not say what should happen. That is an open question for a person, not a criterion. Write the criterion with a value labelled "(proposed)" only if it helps the reviewer, and raise the question.

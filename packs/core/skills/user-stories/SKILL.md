---
name: user-stories
description: Split epics into INVEST user stories with Gherkin acceptance criteria, estimates and dependencies. Use when writing, splitting or reviewing user stories.
---

# User stories

Format: **As a** <named persona>, **I want** <one capability>, **so that** <benefit>.

## INVEST

| Letter | Means | The harness checks |
| --- | --- | --- |
| Independent | Few, acyclic dependencies | No cycles; dependencies point to real stories |
| Negotiable | States the need, not the design | (reviewer) |
| Valuable | A persona benefits on its own | Named persona; "so that" states a benefit |
| Estimable | The team can size it | Estimate on the point scale |
| Small | Fits in a sprint | At or under the maximum points; at most 8 criteria |
| Testable | Clear pass/fail | Every criterion has Given, When and Then, without vague words |

## Splitting patterns

When a story is too big, split by:
1. Workflow steps (search, then select, then confirm).
2. Business rules (standard case first, then each exception).
3. Happy path versus failure paths.
4. Data variations (one channel first, then the others).
5. Interfaces (API first, then the screen).
6. Simple versus complex (manual default first, then smart default).
7. Spikes, only when the unknown blocks estimation, time-boxed and with a question to answer.

## Non-functional requirements

Put each NFR on the stories it constrains as an extra acceptance criterion, e.g. "AC3: Given 50 requests per second, When preferences are read, Then p95 latency is under 300 ms". Every NFR must be covered by at least one story.

## Criteria become the delivery spec

When a story runs through `agenticrig run <KEY>`, the intake agent keeps its AC ids, the tests are named after them, and the traceability matrix reports coverage per criterion.

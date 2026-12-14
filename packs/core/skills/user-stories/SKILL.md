---
name: user-stories
description: Slice epics into vertical, INVEST user stories with named personas, Gherkin criteria, estimates and acyclic dependencies. Use when writing, splitting, ordering or reviewing user stories.
---

# User stories

**As a** <named persona>, **I want** <one capability>, **so that** <benefit to that persona>.

## Slice vertically

- Each story delivers something a persona can use or a stakeholder can see, through every layer it needs. Avoid "build the table" or "create the API" stories unless the epic itself is technical.
- **Walking skeleton first**: the thinnest end-to-end path that delivers value. Then add rules, variations and edge cases as their own stories.

## Splitting patterns

When a story is too big (over the maximum points, or more criteria than allowed):

1. Workflow steps: search, then select, then confirm.
2. Business rules: the standard case first, then each exception.
3. Happy path, then failure paths.
4. Data variations: one channel, format or type first.
5. Interfaces: one entry point first (API, then screen).
6. Simple, then complex: a manual default before a smart one.
7. Performance: make it work, then a separate story with the measurable target.
8. Spike, only when an unknown blocks estimation: time-boxed, with the question to answer as its criterion.

## INVEST

| Letter | Means | The harness checks |
| --- | --- | --- |
| Independent | Few dependencies, none circular | No cycles; dependencies point to real stories |
| Negotiable | The need, not the design | (reviewer) |
| Valuable | A persona benefits on its own | Named persona; "so that" states a benefit |
| Estimable | The team can size it | Estimate on the point scale |
| Small | Fits comfortably in a sprint | At or under the maximum points and criteria |
| Testable | Clear pass or fail | Given, When and Then complete, without vague words |

## Non-functional requirements

Put each NFR on the stories it constrains as its own criterion with the target: `AC3: Given 50 requests per second, When preferences are read, Then p95 latency is under 300 ms`. Every NFR is covered by at least one story.

## Ordering

Order by dependencies, then priority. The result should read as a sensible release sequence: skeleton, core rules, variations, hardening.

## Notes field

Context the team needs (assumptions, related issues, constraints), never a prescribed implementation.

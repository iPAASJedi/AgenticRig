---
name: legacy-characterization
description: Characterise existing and legacy code before changing it - map entry points, extract implicit business rules with confidence levels, choose golden cases for parity tests, find consumers. Use when doing discovery or impact analysis on code a change touches.
---

# Characterising existing code

The goal is to record what the system does today, including the parts nobody wrote down, so a change keeps it or changes it on purpose. Record behaviour; do not judge it.

## Map

Start at the entry points (routes, handlers, jobs, queue consumers, UI actions, stored procedures) and follow the calls to the data. Give `file:line` for each step of the main flow. Note the edges you did not follow.

## Hunt for implicit rules

Most important rules are not named as rules. Look for:

- Default values and fallbacks; what happens when a field is null, empty or missing.
- Ordering, sorting and tie-breaking; first-match-wins logic.
- Case, whitespace, accent and punctuation handling in comparisons.
- Rounding, truncation and numeric precision.
- Dates: time zones, end-of-day boundaries, inclusive versus exclusive ranges, leap years.
- Deduplication, idempotency, retries and their limits.
- Hard-coded limits, magic numbers and feature flags.
- Error paths that silently succeed (caught and ignored exceptions).
- Behaviour in SQL, triggers, views, configuration and scheduled jobs, not only application code.

## Record each rule

| # | Rule (one line) | Where (file:line) | Confidence | Touched by this change? |
| --- | --- | --- | --- | --- |
| R1 | Names match case-insensitively after trimming | legacy/match.sql:42 | High | Yes |

Confidence: **high** when you can see the code that does it; **medium** when it is inferred from several places; **low** when it is a guess from naming or comments. Low-confidence rules become yes/no questions for a subject-matter expert.

If something looks like a bug, record it as current behaviour and say why it looks wrong. The spec decides whether it changes.

## Golden cases

Input and expected output pairs that pin current behaviour, each with its source (test, code path, rule id). Choose the cases that break things: boundaries, nulls, near-duplicates, the oldest data shapes, the exceptions to each rule. Use synthetic values. These become parity tests (Feathers' characterisation tests) that pass before and after the change.

## Consumers and blast radius

Who depends on this code or its data: callers, other services, reports, exports, published APIs and events. What this change could break for each.

## Test landscape

Framework, location, the command that runs the tests, coverage of this area, and the gaps that matter for the change.

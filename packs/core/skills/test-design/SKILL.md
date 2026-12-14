---
name: test-design
description: Design reliable tests from acceptance criteria - test-first, failing for the right reason, boundaries and partitions, deterministic and independent, strong assertions, parity tests for existing behaviour. Use when writing tests or judging whether tests really cover a criterion.
---

# Test design

## From criteria to tests

- At least one test per acceptance criterion, with the id at the start of the name: `AC2: rejects a registration without a date of birth`. A Scenario Outline becomes a table-driven test or one test per row.
- Assert exactly what the Then line says: status, error code, message, fields, stored state, events, and what must not have happened.
- Choose inputs with **equivalence partitions** (one value per class that behaves the same) and **boundary values** (0, 1, max, max + 1, empty, just inside and just outside each limit).

## Fail for the right reason (test-first)

A new test must fail because the behaviour is missing: the planned module, function or route does not exist yet, or returns the wrong result. Not because of a typo, a broken fixture, an unrelated import or a syntax error. Run the tests and read the failure message. Existing tests must keep passing.

## Parity tests

Discovery's golden cases describe current behaviour. Write them as `parity: <case>` tests. They pass now and must keep passing; they protect the rules nobody wrote down.

## Reliable tests

- **Deterministic**: inject the clock, random sources and ids; no real network; no sleeps; no dependence on test order or machine time zone.
- **Independent**: each test builds its own data and cleans up; runs alone or in any order.
- **Fast**: unit level wherever possible; integration tests for the seams the design names (HTTP, storage); leave load and soak tests to the pipeline.

## Test doubles

Fake or stub only what crosses a boundary you do not own (network, third-party services, the clock). Do not mock the module under test or simple value objects. Prefer an in-memory fake with real behaviour over a mock that returns canned values.

## Strong assertions

| Weak | Strong |
| --- | --- |
| `assert.ok(res)` | `assert.equal(res.status, 422)` |
| `assert.ok(body.error)` | `assert.deepEqual(body, { error: "validation", fields: ["dateOfBirth"] })` |
| no check that nothing was stored | `assert.equal(repo.count(), before)` |

Ask: **would this test fail if the code were wrong?** Imagine the obvious bugs (wrong status, check skipped, off-by-one, error swallowed). If the test would still pass, it does not cover the criterion.

## Readable tests

Arrange, act, assert. A failing test's name and message tell the reader what broke without reading the body. Synthetic fixtures, small, next to the tests that use them.

## Never

Skip a test, add `.only`, comment out assertions, or weaken an existing test to make it pass.

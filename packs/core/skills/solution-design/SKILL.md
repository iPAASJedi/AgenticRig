---
name: solution-design
description: Design a change that fits the existing architecture - contracts, data changes and migrations, compatibility, failure modes, observability, rollout and a narrow file plan. Use when writing a technical design or reviewing one.
---

# Solution design

## Fit the architecture you have

- Find the layering and dependency direction already used (for example routes -> services -> repositories -> storage) and keep it. Dependencies point inwards; domain code does not import transport or storage details.
- Reuse existing patterns for validation, errors, configuration, logging and tests before introducing a new one. A new pattern needs an ADR.
- Prefer extending through existing seams (interfaces, strategy objects, configuration) over editing shared code.

## Contracts first

Specify what other code and tests will call, before how it works:

- Functions and interfaces: names, parameters, return types, errors.
- HTTP: an OpenAPI fragment with paths, request and response schemas, status codes and the error format.
- Domain schemas/profiles (when a vertical pack applies): resource types, profiles, search parameters, and error payloads.
- Events and messages: name, schema, producer, consumers, ordering and delivery guarantees.

## Data changes

- Schema diffs or DDL, with defaults and indexes.
- **Expand, migrate, contract**: add the new shape alongside the old, move data and readers, remove the old shape in a later release. Every step is deployable on its own and reversible until the contract step.
- Backfills: idempotent, resumable, sized, and run outside peak hours.
- Retention and deletion for personal data.

## Compatibility and rollout

- Existing clients keep working: additive API changes; new required fields only with versioning.
- Behaviour that changes for existing users goes behind a feature flag or configuration switch with a safe default.
- Rollback: what to revert, in what order, and what happens to data written meanwhile.

## Failure modes

For each dependency and each step: what can fail, what the caller sees, timeouts and retries (with backoff and limits), idempotency, and what is logged. Never swallow errors; never expose internals to callers.

## Observability

The logs (events, not personal data), metrics (rate, errors, duration) and traces needed to tell, in production, that each acceptance criterion is being met, and to diagnose it when it is not.

## Keep the change small

The smallest design that satisfies every criterion. No speculative abstractions or "while we are here" refactoring. If a refactor is a prerequisite, justify it and keep it in scope.

## File plan

Exact file paths; a glob only for a new directory the change creates, at least two levels deep. Never tests (the test stage owns them), never protected paths. Include deletions, renames and the dependency manifest only when a dependency is added.

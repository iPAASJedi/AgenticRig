---
name: requirements-writing
description: Elicit and write verifiable functional and non-functional requirements (ISO/IEC/IEEE 29148, EARS patterns, fit criteria, MoSCoW). Use when generating, reviewing or specifying requirements for an epic, feature or work item.
---

# Writing requirements

## Analyse first

| Look for | Why |
| --- | --- |
| Stakeholders and actors: who uses, operates, pays for, supports, audits | Every functional requirement serves one of them |
| Business rules: eligibility, limits, timing, calculations | State each once, in the requirement that enforces it |
| Data: created, read, changed, retained, deleted; its classification (personal, health, financial) | Drives privacy, security and retention requirements |
| External interfaces and standards (OpenAPI, AsyncAPI, OAuth 2.0, vertical standards from active packs) | Interoperability requirements and contracts |
| Constraints: regulation, existing architecture and behaviour, dates | Constraints are requirements too |

## Functional requirements: EARS

| Pattern | Template | Example |
| --- | --- | --- |
| Ubiquitous | The <system> shall <response>. | The service shall store each preference with the time it was changed. |
| Event | When <trigger>, the <system> shall <response>. | When a member saves quiet hours, the service shall confirm the new window. |
| State | While <state>, the <system> shall <response>. | While quiet hours are active, the service shall hold non-urgent notifications. |
| Unwanted behaviour | If <condition>, then the <system> shall <response>. | If the SMS provider rejects a message, then the service shall retry by email. |
| Optional feature | Where <feature>, the <system> shall <response>. | Where in-app messaging is enabled, the service shall show a badge count. |

Write the unwanted-behaviour requirements deliberately: invalid input, missing data, duplicates, unauthorised access, a dependency failing. Defects live there.

## Non-functional requirements: fit criteria

Every NFR has a measure a tester can apply:

| Category | Good fit criterion |
| --- | --- |
| Performance | p95 under 300 ms at 50 requests per second |
| Availability | 99.9% per calendar month, measured by the synthetic check |
| Security | OWASP ASVS 4.0 level 2 for V2-V4; 0 high findings |
| Privacy | Only opted-in channels stored; deleted within 30 days of opt-out |
| Compliance | Audit record of every change kept for the policy retention window (e.g. 6 years, SOC 2 / ISO 27001) |
| Accessibility | WCAG 2.2 AA with 0 failures |
| Observability | 100% of changes logged and visible within 60 s, without personal data |
| Interoperability | Payloads pass the agreed API schema (e.g. OpenAPI 3.1 or pack standard) with 0 errors |

Other categories: reliability, scalability, usability, maintainability, data-retention. If a required category does not apply, write the NFR that says so and how that was confirmed.

## Quality bar (29148)

Each requirement is **necessary** (has a source), **singular** (one "shall"), **unambiguous**, **verifiable**, **feasible**, and says **what, not how**. The set is **complete** for the scope and **consistent**.

Words the harness rejects: fast, quickly, easy, simple, intuitive, user-friendly, robust, seamless, flexible, efficient, optimal, best, minimal, sufficient, adequate, appropriate, as appropriate, if possible, as needed, etc., and/or, TBD, approximately, significant, various.

## Source, priority and gaps

- `source`: the epic, the brief, an issue key, a file path, a regulation, or "proposed" when you suggest a value the inputs do not give (and raise a question).
- MoSCoW: **must** (release fails without it), **should** (important, workaround exists), **could** (nice to have), **wont** (agreed not now; recorded so it is not rediscovered).

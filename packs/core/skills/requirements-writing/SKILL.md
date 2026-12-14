---
name: requirements-writing
description: Write verifiable functional and non-functional requirements (EARS patterns, fit criteria, MoSCoW). Use when generating or reviewing requirements for an epic or feature.
---

# Writing requirements

A good requirement is necessary, unambiguous, singular, verifiable and traceable (ISO/IEC/IEEE 29148).

## Functional requirements: EARS

| Pattern | Template | Example |
| --- | --- | --- |
| Ubiquitous | The <system> shall <response>. | The service shall store each preference with the time it was changed. |
| Event | When <trigger>, the <system> shall <response>. | When a member saves quiet hours, the service shall confirm the new window. |
| State | While <state>, the <system> shall <response>. | While quiet hours are active, the service shall hold non-urgent notifications. |
| Unwanted | If <condition>, then the <system> shall <response>. | If the SMS provider rejects a message, then the service shall retry by email. |
| Optional | Where <feature>, the <system> shall <response>. | Where in-app messaging is enabled, the service shall show a badge count. |

One "shall" per requirement. Split "and" into two.

## Non-functional requirements: fit criteria

Every NFR needs a measure a tester can apply:

- Performance: "p95 under 300 ms at 50 requests per second", not "fast".
- Availability: "99.9% per calendar month".
- Accessibility: "WCAG 2.2 AA".
- Security: a named control set (OWASP ASVS level, CIS benchmark) or a measurable rule.
- Privacy and compliance: the rule and its citation (for example HIPAA 45 CFR 164.312(b)).
- Observability: what is logged or measured, and how fast it is visible.

## Words the harness rejects

fast, quickly, easy, simple, intuitive, user-friendly, robust, seamless, flexible, efficient, optimal, best, minimal, sufficient, adequate, appropriate, as appropriate, if possible, as needed, etc., and/or, TBD, approximately, significant, various.

## Priority (MoSCoW)

must (release fails without it), should (important, workaround exists), could (nice to have), wont (agreed not now; record it so it is not rediscovered).

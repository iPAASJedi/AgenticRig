---
name: hipaa-breach-response
description: HIPAA Breach Notification Rule (45 CFR 164.400-414) duties and what agents must do when PHI may have been exposed. Use when a sensor flags possible PHI exposure, when writing incident, logging or export features, or when drafting release notes for changes that touch PHI.
---

# Breach response

## What the rule requires (45 CFR Part 164, Subpart D)
- **Presumption (164.402):** an impermissible use or disclosure of PHI is presumed to be a breach unless a documented risk assessment shows a low probability of compromise. The assessment weighs at least four factors: the nature and extent of the PHI, who received it, whether it was actually acquired or viewed, and how far the risk was mitigated.
- **Unsecured PHI** is PHI not rendered unusable, unreadable or indecipherable to unauthorised people, for example by encryption that meets HHS guidance. Encrypted data whose keys were not exposed generally does not trigger notification.
- **Individuals (164.404):** without unreasonable delay and no later than 60 calendar days after discovery. Discovery is the first day the breach is known, or would have been known with reasonable diligence.
- **Media (164.406):** when more than 500 residents of a state or jurisdiction are affected.
- **HHS (164.408):** at the same time as individual notice when 500 or more people are affected; otherwise logged and reported within 60 days after the end of the calendar year.
- **Business associates (164.410):** notify the covered entity without unreasonable delay and no later than 60 calendar days after discovery, identifying each affected individual where possible. A business associate agreement often sets a shorter deadline; the shorter one applies.
- **Law enforcement delay (164.412)** and **burden of proof (164.414):** the organisation must be able to prove notices were made, or that an event was not a breach.

## What agents do
- Agents never decide whether something is a breach and never notify anyone. That is a human, legal and privacy-office decision.
- If a guard or sensor flags possible real PHI in code, logs, fixtures or a prompt, **stop and escalate**. Do not "clean it up quietly": the harness records the event in the hash-chained audit log, and that record is evidence the privacy office may need.
- Features you build should make breach response possible:
  - access audit events that show who saw which record and when (164.312(b))
  - the ability to list every record a given user or integration touched in a time window
  - export and integration code that records what left the system, to whom, and when
- Release notes for any change that touches PHI state: what data is involved, where it flows, how it is protected in transit and at rest, and how to roll back.

## Records the harness keeps
Security Rule documentation must be retained for 6 years from creation or last effective date, whichever is later (164.316(b)(2)(i)). AgenticRig never deletes its own audit logs, specs, designs or traceability files. Keep the `.agenticrig/runs/` evidence and the repository history for at least that long.

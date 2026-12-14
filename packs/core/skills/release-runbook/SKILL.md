---
name: release-runbook
description: Prepare a release that on-call can deploy, verify, monitor and roll back - change record, prerequisites, verification, monitoring thresholds, rollback triggers, irreversible changes, communication. Use when writing release notes, a change record or a deployment runbook.
---

# Release runbook

Written for someone deploying at 2 a.m. who has never seen the change: bullets, numbers, no narrative.

## Change record

Work item, risk tier and reason, branch, commit, pull request, acceptance criteria with coverage, approvals (gate, person, time), open review findings. Missing facts are written as **gaps**, never filled in.

## Prerequisites

Configuration keys and secrets to set (by name, never value), feature flags and their initial state, migrations and their order, dependent services that must be deployed first, data backfills.

## Verification right after deployment

| Check | How | Expected |
| --- | --- | --- |
| Health endpoint | `GET /health` | 200 with the new version |
| Main criterion | smoke request for the happy path | the result the criterion states |

## Monitoring for the first hours

The signals that show the change working or failing, each with a threshold for action:

| Signal | Normal | Act when |
| --- | --- | --- |
| 5xx rate on the changed endpoint | < 0.1% | > 1% for 5 minutes |
| p95 latency | < 300 ms | > 600 ms for 10 minutes |

Include the specific log events or metrics the design introduced.

## Rollback

- **Trigger**: which signal at which threshold, or which failed check.
- **Steps**: in order, with who does them and how long they take (turn the flag off first when there is one).
- **Data**: what happens to records written by the new version.
- **Irreversible changes** (destructive migrations, sent messages, external side effects): say so plainly and describe the forward fix instead.

## Communication

Who needs to know before and after: support (what users may notice), operations, compliance, and users if behaviour changes for them.

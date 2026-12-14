---
name: adr-writing
description: Record architecture decisions as short ADRs (context, decision, alternatives, consequences) with numbering and status. Use when a design makes a decision that is contestable, expensive to reverse, or departs from an existing ADR or convention.
---

# Architecture decision records

## When to write one

- A new dependency, framework, pattern or service.
- A data model, API or event contract change other teams rely on.
- A decision someone could reasonably disagree with, or one that is expensive to reverse.
- A departure from an existing ADR or from the repository's CLAUDE.md.

Not for choices the conventions already make.

## File and number

`docs/adr/NNNN-short-kebab-title.md`, numbered one after the highest existing ADR (`0007-use-luxon-for-time-zones.md`). Never reuse or renumber.

## Template

```markdown
# 7. Use luxon for time zone handling

Status: Proposed
Date: 2026-12-13
Work item: MYHLTH-42

## Context
The forces at play: the problem, constraints, requirements (with ids) and facts that make a decision necessary. Neutral, no solution yet.

## Decision
We will ... One or two short paragraphs in active voice.

## Alternatives considered
- Option A: what it is; why not chosen.
- Option B: what it is; why not chosen.

## Consequences
- Good: what becomes easier.
- Bad: what becomes harder, new risks, costs, follow-up work.
```

## Status

`Proposed` when the design writes it: the design gate decides. Later states: `Accepted`, `Superseded by 0012`, `Deprecated`. To change a decision, write a new ADR that supersedes the old one, and update the old one's status line only.

## Style

One decision per ADR. Short: a reviewer should read it in two minutes. Facts and trade-offs, not advocacy.

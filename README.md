# AgenticRig

**Agents bring the power. The rig decides where it goes.**

AgenticRig is an Agentic SDLC harness built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview). It takes an epic from requirements to a backlog of user stories, and each story from spec to a reviewed pull request. Each lifecycle stage is a scoped agent, guarded before it acts, checked by deterministic sensors after it acts, and stopped at human gates set by risk.

> Standing rigging is the guardrails that never move; running rigging is the gates we trim by risk.

| Sailing | AgenticRig |
| --- | --- |
| Wind | The model's raw power |
| Sails | Stage agents turning that power into work |
| Standing rigging | Guides: tool lists, write scopes, protected paths, command allow-lists, sensors |
| Running rigging | Gates and budgets, tightened or loosened by risk tier |
| The crew | People at the approval gates |

## Two lanes

```
Plan:    Jira epic ──> requirements ─(requirements gate)─> epic ─(epic gate)─> stories ─(backlog gate)─> Jira: epic updated, stories created
Deliver: Jira story ──> intake ─(spec gate)─> discovery ─> design ─(design gate)─> test ─> build ─> review ──> PR ─(merge: human)
                                                                                                          └─> release ─(release gate)
```

The **plan lane** (`agenticrig plan <EPIC>`) shapes work: it generates requirements, enhances the epic and splits it into user stories. The **delivery lane** (`agenticrig run <STORY>`) builds one story. Both use the same rig: scoped agents, checks after every stage with feedback, risk-tiered gates, budgets, the kill switch and a hash-chained audit log.

## The specialists

Every stage is played by a specialist built from three layers:

- **Role prompt** (`prompts/<stage>.md`), always loaded: the stage's contract. Who you are, what you read, what you hand over and to whom, which output fields to return, what the harness enforces. A shared preamble (`prompts/common.md`) carries the operating principles every agent follows.
- **Skills** (in packs), loaded by the agent when it reaches the step they help with: the expertise. How to write Gherkin, EARS requirements, ADRs, deterministic tests, secure code, a code review, a rollback plan; and, with the HLS pack, PHI handling, HIPAA safeguards and FHIR R4. Each stage gets only its own skills: the SDK's `skills` allow-list hides the rest, and the guard refuses any other `Skill` call. Skill loads are recorded in the audit log and shown when a stage passes.
- **The harness**: the rules. Tool lists, write scopes, sensors, checks and gates, whatever the prompt or skill says.

Prompts define the job, skills carry the expertise, the harness enforces the rules.

| Lane | Stage | Specialist | Core skills | HLS pack adds (plus `phi-handling` everywhere) |
| --- | --- | --- | --- | --- |
| Plan | requirements | Senior requirements engineer | `requirements-writing` | `hipaa-technical-safeguards`, `hipaa-deidentification`, `fhir-r4-validation` |
| Plan | epic | Senior product manager | `product-outcomes` | |
| Plan | stories | Agile product owner and coach | `user-stories`, `gherkin-criteria` | |
| Deliver | intake | Senior business analyst, BDD | `gherkin-criteria`, `requirements-writing` | `hipaa-technical-safeguards`, `fhir-r4-validation` |
| Deliver | discovery | Legacy modernisation specialist | `legacy-characterization` | `hipaa-deidentification` |
| Deliver | design | Principal software architect | `solution-design`, `adr-writing`, `secure-coding` | `hipaa-technical-safeguards`, `fhir-r4-validation` |
| Deliver | test | Senior test engineer, test-first | `test-design`, `gherkin-criteria`, `traceability` | `hipaa-deidentification`, `fhir-r4-validation` |
| Deliver | build | Senior software engineer | `secure-coding`, `test-design` | `hipaa-technical-safeguards`, `fhir-r4-validation` |
| Deliver | review | Staff engineer, independent review | `code-review`, `test-design`, `secure-coding`, `traceability` | `hipaa-technical-safeguards`, `fhir-r4-validation` |
| Deliver | release | Release and change manager, SRE | `release-runbook`, `traceability` | `hipaa-breach-response` |

Packs assign skills to stages in `agenticrig-pack.json` (`stageSkills`, with `"*"` for every stage); a repository can add more with `skills:` on a stage or `planning.skills`. Every name is checked when the config loads, so a typo fails at once instead of silently hiding guidance.

Tests keep the layers in step: a prompt must mention every field its stage returns, and every skill a prompt tells the agent to load must be enabled for that stage. Review and release get the run's facts (approvals, commit, branch, stage summaries) in their task, because run state is protected from agents.

## The plan lane: requirements, epic and user stories

| Stage | The agent produces | The harness checks before a person sees it |
| --- | --- | --- |
| `requirements` | Functional (FR-n) and non-functional (NFR-n) requirements with rationale, fit criterion, MoSCoW priority and source; assumptions; out of scope; open questions | One "shall" per statement; no vague words (fast, user-friendly, as appropriate, TBD, ...); NFR fit criteria have a number or a named standard; ids unique; every required NFR category covered (config plus packs: the HLS pack adds privacy and compliance) |
| `epic` | Outcome-oriented title, problem, outcome, personas, scope in and out, success metrics with baseline and target, the requirements it carries, risks, dependencies | Every "must" requirement carried; every metric target has a number; scope stated both ways |
| `stories` | INVEST user stories: named persona, Gherkin acceptance criteria, requirement trace, estimate, priority, dependencies | Named persona, Given/When/Then complete and concrete, estimate on the scale and under the maximum (else split), at most 8 criteria, acyclic dependencies, every must/should requirement and every NFR covered |

- **Planning agents only read.** They get `Read`, `Grep` and `Glob` on the repository and the read-only Jira tools. The harness renders `docs/agenticrig/<EPIC>/requirements.md`, `epic.md` and `stories.md` from their checked output.
- **Every output is also scanned** for secrets and pack patterns (PHI with the HLS pack) before it can reach Jira.
- **Gates:** `requirements` at medium and high risk, `epic` at high risk (configurable in `planning.gates`), and `backlog` always, because approving it writes to Jira. Rejecting a gate with a comment sends that stage back with the comment, and everything planned from it becomes stale and needs approval again.
- **Publishing** after the backlog gate: the epic's description is replaced by the enhanced version with the **original kept at the end** (or posted as a comment with `planning.epicUpdate: comment`), each story is created as a child of the epic, and dependencies become "Blocks" links. Progress is saved after every call, so a failure part-way can be re-run without duplicates. A summary comment with the coverage table goes on the epic.
- **Traceability:** `.agenticrig/plans/<EPIC>/requirements-trace.csv` maps every requirement to its stories and Jira issues. Each story's acceptance criteria become the delivery spec when it goes through `agenticrig run`, which keeps their ids.

```bash
agenticrig plan MYHLTH-1                       # plan from the epic in Jira
agenticrig plan MYHLTH-1 --brief docs/prd.md   # also use a brief, PRD or meeting notes
agenticrig approve MYHLTH-1 requirements --by product.owner@example.com
agenticrig approve MYHLTH-1 backlog --by product.owner@example.com
agenticrig plan MYHLTH-1                       # continue: publish to Jira
agenticrig plan DEMO-1 --dry-run --yes --repo /path/to/any/git/repo   # offline, with two deliberate mistakes the checks catch
```

## How a delivery run works

The **orchestrator is ordinary code**, not an LLM. It owns stage order, gates, retries, budgets and the kill switch. For every stage it:

1. Starts **one Agent SDK session** with that stage's role prompt, tool list, model and turn limit (`permissionMode: "dontAsk"`, so nothing outside the stage's tool list can run).
2. Runs a **PreToolUse guard** on every tool call: write scope (the design stage's file plan for the build stage), protected paths, command allow-list, and content scans for secrets and pack patterns such as PHI, and pack validators such as FHIR R4 (a write that would add a FHIR validation error is refused). Denials happen *before* the action and hold in any permission mode.
3. For the design stage, checks the **design contract**: every acceptance criterion traced to files; a file plan of exact paths or narrow globs (no `src/**`, no test files, no protected paths); new dependencies matched by a manifest change; listed ADRs written; and the design document's file plan identical to the structured one. The file plan then becomes the build stage's write scope, and the build stage may read tests but never write them.
4. Runs the stage's **sensors** when the agent finishes: tests (red for the test stage, green for build), drift (files outside the plan, deleted tests, `skip`/`only` markers), progress, secrets, pack patterns, and pack sensors such as `fhir-r4`.
5. If anything fails, it **resumes the same session** with the exact failures ("silent success, verbose failure") and retries, up to `maxAttemptsPerStage`. Then it **escalates** to a person and comments on the Jira issue.
6. Checks the stage's **gate** if the issue's risk tier requires it. Gates pause the run until a named person approves, or send the stage back with their comment.

Everything is recorded in a **hash-chained audit log**. The review stage produces a **traceability matrix** (criterion → tests → commit → approvals) that goes into the pull request and the Jira issue.

## Quick start

Requires Node.js 18.14+ and git.

```bash
npm install
cp .env.example .env          # then fill it in (see below)
npm run typecheck && npm test # 110 tests, no API key needed

# See the whole rig work offline, with a deliberate drift attempt that the guard blocks:
npx tsx src/cli.ts run DEMO-1 --dry-run --yes --repo /path/to/any/git/repo

# Check FHIR R4 files by hand (exit code 1 on errors; --json prints an OperationOutcome):
npx tsx src/cli.ts validate-fhir test/fixtures/fhir/patient-invalid.json
```

### Connect Jira 

1. Create an API token at <https://id.atlassian.com/manage-profile/security/api-tokens>.
2. In `.env`, set `JIRA_EMAIL` and `JIRA_API_TOKEN`. `JIRA_BASE_URL` defaults to `...`.
3. Optionally set `jira.projectKey` and the transition names in `agenticrig.config.yaml` to match your workflow.
4. Check the connection: `npx tsx src/cli.ts doctor --repo /path/to/target/repo`.

Agents get **read-only** Jira tools (`get_issue`, `search_issues`) through an in-process MCP server. Only the orchestrator writes to Jira: run status, gate requests, escalations and the coverage table.

### Connect GitHub (iPAASJedi/AgenticRig)

- The orchestrator creates a branch `agenticrig/<KEY>-<summary>`, commits after the build stage, and pushes after review **using your own git credentials**. Agents can never push: `git push` is always denied by the guard.
- Set `GITHUB_TOKEN` (fine-grained, "Pull requests: read and write" on the target repo) to open the PR automatically as a draft. Without it, the harness prints a link to open the PR yourself.
- PRs go to `GITHUB_REPOSITORY` or `github.owner`/`github.repo` in the config (default `iPAASJedi/AgenticRig`). Point it at the repository the harness delivers into.

### Model access

Set `ANTHROPIC_API_KEY`, or use a cloud provider: `CLAUDE_CODE_USE_BEDROCK=1`, `CLAUDE_CODE_USE_VERTEX=1` or `CLAUDE_CODE_USE_FOUNDRY=1` with that provider's usual credentials.

## Commands

```bash
agenticrig plan <EPIC> [--brief <file>] [--interactive] # requirements, epic and stories; publish to Jira
agenticrig run <KEY> [--repo <path>] [--interactive]   # start or resume a delivery run
agenticrig approve <KEY> <gate> --by <name> [--reject --comment "..."]
agenticrig rework <KEY> --from <stage> --by <name> --reason "..."   # send an approved run back to a stage
agenticrig report <KEY>                                 # delivery report now (also written at release approval)
agenticrig status <KEY>
agenticrig kill [<KEY>]                                 # stop before the next step (delete the KILL file to resume)
agenticrig verify-audit <KEY>                           # check the audit hash chain
agenticrig doctor                                       # config, model, Jira, GitHub and repo checks
```

Run them with `npx tsx src/cli.ts ...` during development, or `npm run build` and `node dist/cli.js ...`.

- **Planning gates** are `requirements`, `epic` and `backlog` (requests under `.agenticrig/plans/<EPIC>/gates/`). **Delivery gates** are `spec`, `design`, `merge` and `release`. By default: low risk has none, medium has `spec`, high has `spec`, `design` and `release`. Without `--interactive`, a gate writes a request under `.agenticrig/runs/<KEY>/gates/` and the run pauses; `approve` records the decision and `run` continues.
- **Separation of duties:** whoever started a high-risk run cannot approve its gates.
- **Change propagation:** edit `specs/<KEY>.md` and run again. Every downstream stage is marked stale and re-runs, and gates are asked again.
- **Rework after approval:** `rework <KEY> --from <stage> --by <name> --reason "..."` sends a run back once its gates are approved (a decision changed, or a later finding shows the spec was wrong). That stage runs again with the reason as feedback; every later stage that passed is marked stale and runs again after it; every gate from that stage on is cleared and needs a new decision. The branch, commits and pull request are kept: the pull request gets the new commits and an updated description. On a re-run, "a file changed" and "tests fail before the code" are reported but not required, because the code already exists and changing nothing can be right; tests green, drift, secrets and the review still decide.
- `--yes` auto-approves gates and is refused unless `--dry-run` is set.

## Configuration

Everything lives in [`agenticrig.config.yaml`](agenticrig.config.yaml). A target repository can carry its own copy, which takes precedence. Prompt and pack paths in it resolve in the target repo first, then in the harness, so it can reuse the harness defaults by name and override any one of them with a local file.

| Section | What it controls |
| --- | --- |
| `stages` | Order, role prompt, tool list, `writeScope` (`{issue}` and `{plan}` placeholders), `bashAllow`, sensors, gate, `maxTurns`, `skipForTiers` |
| `sensors` | `command` sensors (`expect: pass` or `fail`) and built-ins: `drift`, `progress`, `secrets`, `patterns`, `file-exists` |
| `risk` | Default tier and rules by label, component, issue type or summary regex; the highest matching rule wins, and the intake agent can raise the tier but never lower it |
| `gates` | Which gates apply at each tier |
| `budgets` | Run budget in USD, attempts per stage, and advisory/warning/critical thresholds (100% stops the run) |
| `protectedPaths` | Paths no agent may read or write: secrets, `.git`, the harness's own config and run state |
| `confluence` | Space, parent page and which pages (epic, stories, story, design) the harness keeps in Confluence |
| `guardrails` | Input screening (block, warn, off), raising risk on injection signals, and the read-only guidance paths |
| `project.promptPreamble` | Shared operating principles (`prompts/common.md`) put in front of every role prompt |
| `planning` | Plan-lane prompts, gates by tier, required NFR categories, story point scale and maximum, criteria per story, extra vague terms, story issue type, how the epic is updated, dependency link type, story points field, labels |
| `packs` | Plugin packs loaded into every session |

## Packs (vertical extensions)

A pack is a [Claude Code plugin](https://code.claude.com/docs/en/plugins) folder (skills, agents, hooks, MCP servers) plus an `agenticrig-pack.json` that can assign **skills to stages**, and add **pattern sensors**, **content validators** (run on the whole file before a write), **sensors** and the stages they run in, **protected paths**, **risk rules** and **required NFR categories** for planning. Packs only add: they cannot lower a risk tier, remove a stage's sensors or redefine a sensor the config already defines. The core never changes.

- `packs/core`: a skill per discipline: requirements writing, product outcomes, user stories, Gherkin criteria, legacy characterisation, solution design, ADR writing, test design, secure coding, code review, release runbooks, traceability.
- `packs/hls`: healthcare and life sciences, built around HIPAA (45 CFR Parts 160 and 164). Five sensors block Safe Harbor identifiers, PHI in logs, unencrypted transport and weakened TLS or crypto before they are written; protected paths keep real clinical data (HL7, X12, DICOM, extracts) out of reach; risk rules make PHI work high risk; and skills cover technical safeguards, de-identification and breach response. It also validates FHIR R4: built-in structural checks before every write and in the test and build stages, with the official HL7 validator or a server's `$validate` as optional deeper layers (`agenticrig validate-fhir` runs the same checks by hand). See [`packs/hls/README.md`](packs/hls/README.md), the HIPAA control map in [`packs/hls/hipaa/controls.yaml`](packs/hls/hipaa/controls.yaml) and the FHIR check map in [`packs/hls/fhir/checks.yaml`](packs/hls/fhir/checks.yaml). Enable it in `packs:`.

## Evidence produced per run

Plans keep theirs under `.agenticrig/plans/<EPIC>/`: `state.json`, `audit.jsonl`, `gates/`, `requirements-trace.csv`, and `publish-preview.json` (exactly what would be sent to Jira) in a dry run.

Under `.agenticrig/runs/<KEY>/` in the target repo (git-ignored automatically):

- `state.json`: stages, attempts, costs, guard blocks, gates and approvers
- `audit.jsonl`: every tool call (allowed or denied), sensor result, gate decision and budget event, hash-chained
- `traceability.csv`: one row per acceptance criterion
- `gates/*.json`: gate requests and decisions

In the repository itself: `specs/<KEY>.md`, and `docs/agenticrig/<KEY>/discovery.md`, `design.md` and `release-notes.md`.

## Project layout

```
src/
  cli.ts, doctor.ts
  orchestrator/   orchestrator.ts (delivery state machine), risk.ts, prompt.ts, state.ts
  planning/       planner.ts (plan lane), quality.ts (requirement, epic and INVEST checks), render.ts, publish.ts, types.ts, dryRun.ts
  agents/         runner.ts (Agent SDK session per stage), dryRun.ts (offline runner), outputs.ts (structured outputs)
  guards/         policy.ts (pure guard), hooks.ts (PreToolUse, PostToolUse, PermissionDenied)
  sensors/        runner.ts (command and built-in sensors), patterns.ts (secrets and pack patterns)
  fhir/           validate.ts (built-in R4 checks), external.ts ($validate, HL7 validator), r4.ts, cli.ts
  gates/          gates.ts (file, interactive, dry-run auto-approve)
  evidence/       audit.ts (hash chain), traceability.ts
  integrations/   jira/ (REST client, Markdown to ADF, read-only MCP tools), confluence/ (v2 page client, publisher), github/ (branch, commit, push, PR)
  budget/         budget.ts
prompts/          common.md (shared operating principles) and one role prompt (the contract) per stage, delivery and planning
packs/            core and hls plugin packs
scripts/          install-fhir-validator.sh
test/             node:test suites (guards, sensors, audit, risk, Jira client, HIPAA, FHIR, planning, orchestrator end to end)
```

## Validation results on the Jira issue

With `jira.validationComments` (on by default), every stage's checks are commented on the issue when the stage finishes: a table of each check (tests red or green, drift, secrets, PHI patterns, FHIR, design contract) with its result, and what earlier attempts got wrong before the agent fixed it. A stage that fails after its last attempt gets the same report, marked as needing a person. Reports are redacted like any other output, and a resumed run posts any it still owes.

## Decisions in Jira comments

People record decisions where the conversation happens, usually in comments, not by editing the description. With `jira.readComments` (on by default), intake and discovery read people's comments on the issue, and planning reads the epic's. The harness leaves out its own comments (they start with `[AgenticRig]`), keeps the most recent `jira.maxComments` (20), and treats them like the description: screened for secrets and personal data before any model call (a hit stops the run, naming the comment), checked for instruction-like text (which raises the run to high risk), and fenced as data in the prompt. Agents are told that a later comment overrides what came before it, to name the comments they relied on, and to record conflicts as open questions. Later stages work from the approved spec, which carries the decisions, so a person sees every decision at the spec gate before anything is built from it.

## Confluence: living documentation

With `confluence.enabled`, the harness keeps a page tree in a Confluence space in step with the pipeline, and links every page to its Jira issue (a web link on the issue). Agents have no Confluence access: the harness publishes after the stage that produced the content has passed its checks, and the page's status line follows the gate.

| When | Page | Under | Linked from |
| --- | --- | --- | --- |
| Plan: `epic` stage passes | `<EPIC>: <title>`: enhanced epic and its requirements | `parentPageId` (default: space home) | the epic |
| Plan: `stories` stage passes | `<EPIC>: User stories`: backlog, coverage, every story | the epic page | the epic |
| Plan: backlog published to Jira | `<STORY>: <title>`: one per story | the user stories page | each story |
| Deliver: `intake` passes | the story page, updated with the approved spec (planned pages are found through the story's web link, so renames do not duplicate) | where it is, or `parentPageId` | the story |
| Deliver: `discovery` passes | `<STORY>: Discovery`: map, existing rules, golden cases, consumers | the story page | the story |
| Deliver: `design` passes | `<STORY>: Solution design`: the blueprint, linking to its ADR pages | the story page | the story |
| Deliver: `design` passes | `ADR-NNNN: <title>` (prefix with `adrTitlePrefix` if repositories share a space), one page per ADR the run wrote or the design names | the design page, or `adrParentPageId` for one ADR log | the story |
| Any gate approved | the page's status line ("awaiting the design gate", "approved by ... on ...") | | |

`agenticrig publish <KEY>` brings a run's pages up to date at any time (for example after turning a page kind on mid-run); approvals made with `agenticrig approve` update the pages' status lines straight away. Pages are screened like any other output (secrets, PHI) and are not published if anything matches. Publishing is idempotent (pages are found again by web link, then title) and never blocks a run: a Confluence error is logged and audited, and the next update retries. The pull request links the story and design pages. In a dry run, `confluence-preview.json` in the run or plan folder shows what would be published. Edits made directly in Confluence are replaced on the next update; change the source through the pipeline. `doctor` checks the space.

## Delivery report: DORA metrics, time and cost

When the release gate is approved, the harness writes a delivery report and publishes it as a Confluence page under the story page (`<KEY>: Delivery report`), linked from the issue, with a one-line summary comment on the issue. The figures are kept in `.agenticrig/runs/<KEY>/delivery-report.json`, and `agenticrig report <KEY>` writes it at any time.

- **DORA metrics**, for the change and for the repository over `reporting.windowDays` (30): change lead time (first commit on the run's branch to release approval), deployment frequency (release approvals in the window), change fail rate and failed deployment recovery time (only when `reporting.incidentJql` finds incidents linked to released stories; never estimated), and deployment rework rate (releases whose issue type or label marks a fix). AgenticRig approves releases and does not deploy, so release approval stands in for deployment until a deploy event is connected; the page says so.
- **Time:** agent working time per stage (from the audit log, every attempt and rerun), how long each gate waited for a person, and the time between steps.
- **Cost:** model spend per stage (from the Agent SDK, including retries and rework), the cost of rework after approval, the story's share of its epic's planning cost, an optional human review estimate (`reporting.humanHourlyRateUsd` x `reviewMinutesPerGate` per gate decision), the end-to-end total, cost per acceptance criterion and budget used.
- **Pipeline quality** (not DORA): first-pass yield, attempts, guard blocks, gate rejections, reworks and criteria coverage.
- **Guardrails applied during delivery:** every guardrail in force on the run with what it did, from the audit log: input screening and prompt-injection signals, risk tier and gates, fencing of untrusted content, the tool guard (calls checked and blocked, by rule), write scope and read-only paths, the skills allow-list, secrets, pack content patterns (HIPAA) and FHIR checks (passed, or caught and fixed), tests first and test ownership, the design contract, independent review, separation of duties, harness-only actions, outbound screening, budget and kill switch, and whether the audit hash chain is intact. Failures are reported, not hidden: a broken chain or a requester approving their own gate shows as such.
- **Guardrails that apply in production:** the controls the released change relies on, declared by packs (`runtimeGuardrails` in `agenticrig-pack.json`; the HLS pack adds no patient data in logs, TLS, current cryptography, access audit, synthetic data only and FHIR conformance, with their 45 CFR references), each with the check that covered it before release and what production must do to keep it. The release notes' monitoring and rollback sections are included as the change's own production guardrails; if they are missing, the page says so. AgenticRig does not observe production, and the page says that too.

## Guardrails

| Layer | What is enforced, in code |
| --- | --- |
| **Prompts** | Role prompt and shared principles always loaded; tests keep prompts in step with output fields and skills. The principles tell every agent that issues, briefs, files and tool results are data, not instructions. |
| **Input** | Before any model call, the work item and brief are screened with the secret sensor and every pack sensor marked `scanInputs` (the HLS identifier sensor). A hit stops the run (`guardrails.inputScreening: block`), records sensor and line but never the value, and comments on the issue. Instruction-like text (ignore your instructions, approve the gate, send the token, fake `<system>` tags) raises the run to high risk so every gate applies. Jira text, briefs and Jira tool results are fenced as `<untrusted-content source="...">`, and the read-only Jira tools redact anything the input sensors match. |
| **Agents** | One scoped session per stage: tool list, write scope, command allow-list, protected paths, content scans, FHIR validation, stage skills only. **Agent guidance is read-only**: `CLAUDE.md`, `AGENTS.md`, `.claude/`, `prompts/`, `packs/`, CI configuration and the harness config can be read by every agent but written by none, and the design check rejects any file plan that includes them (`guardrails.readOnlyPaths`). Agents never commit, push or write to Jira. Budgets, turn and attempt limits, kill switch, hash-chained audit. |
| **Output** | Structured output checked against a schema; deterministic checks for requirements, epics, stories and designs; tests red then green; drift, secrets and PHI sensors; independent review; people at the spec, design, merge, release and backlog gates. |

Containment does not depend on the model obeying: a prompt-injected agent still cannot write outside its scope, change its own guidance, reach the network with the shell, or approve anything.

## Security notes

- Credentials come only from the environment (`.env` is git-ignored and is a protected path for agents).
- Prompt and tool-output content is not written to the audit log: only paths, commands, sizes and decisions.
- Run agents in a container or VM for production use; see the Agent SDK [hosting](https://code.claude.com/docs/en/agent-sdk/hosting) and [secure deployment](https://code.claude.com/docs/en/agent-sdk/secure-deployment) guides for egress proxies and isolation.

## Roadmap

- Jira webhook or label trigger to start runs automatically
- Grafana dashboards for cost, gate wait and DORA metrics. Telemetry export already works: set `CLAUDE_CODE_ENABLE_TELEMETRY=1` and the standard `OTEL_*` variables (see `.env.example`)
- SSO identity for approvers instead of `--by`
- Golden-task regression suite for harness changes

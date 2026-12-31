<img width="1147" height="646" alt="image" src="https://github.com/user-attachments/assets/69f23a9d-438c-432e-b426-1186597c7fb3" />

# AgenticRig

**Agents bring the power. Rig decides where it goes.**

AgenticRig is an Agentic SDLC harness. It takes an epic from requirements to a backlog of user stories, and each story from spec to a reviewed pull request. Each lifecycle stage is a scoped agent, guarded before it acts, checked by deterministic sensors after it acts, and stopped at human gates set by risk.  A proposed extension adds code intelligence: agents reach the project’s language servers over LSP, as VS Code does, through tools the harness controls.

Standing rigging is the guardrails that never move; 
Running rigging is the gates we trim by risk.

| Sailing | AgenticRig |
| --- | --- |
| Wind | The model's raw power |
| Sails | Stage agents turning that power into work |
| Charts and compass | Language servers: a semantic map of the code|
| Standing rigging | Guides: instruction files, pack plugins, deny rules, architecture checks, tool lists, write scopes, protected paths, command allow-lists, sensors |
| Running rigging | Gates and budgets, tightened or loosened by risk tier |
| The crew | Humans at the approval gates |

Product epics and user story - https://agenticjedi1.atlassian.net/jira/software/projects/AGNTRIG/list?jql=project+%3D+%22AGNTRIG%22+AND+status+%3D+%27To+Do%27&atlOrigin=eyJpIjoiNWY5YTg3ZWQ3MTgyNGU2MmJhYjk2Njg3ZjIzNmNjNWYiLCJwIjoiaiJ9

## Solution overview
The harness sits between the people who start and approve work and the systems it changes. Only the orchestrator talks to Jira, GitHub and Confluence; only the stage agents talk to models, and every one of their tool calls passes the guard. With code intelligence on, the project’s language servers run beside the agents in the sandbox and answer only through the harness.

<img width="468" height="500" alt="image" src="https://github.com/user-attachments/assets/40c275a0-03e4-48dc-a129-470ae0db86c0" />

Read it top down: engineers start runs from the CLI or the [web console](#web-console); the orchestrator, which is code, runs each stage as one agent session, holds it to its guides and sensors, stops at the approvers’ gates, and only then writes to the integrations. Packs add vertical rules, and every step leaves evidence in the target repository. Code intelligence, proposed, gives the stages the language servers’ navigation and diagnostics.

## Component view
The code is split by responsibility so that each control is in one place and can be tested on its own. The guard, for example, is a pure function (policy.ts) that the SDK hooks call, so it is tested without a model.

<img width="468" height="394" alt="image" src="https://github.com/user-attachments/assets/11393a18-d5d2-4a1e-94cb-9af72ac7751e" />

The control layer calls every other module; nothing below it calls back up. The agent runner is the only module that starts a model session, and the SDK sends every tool call through the guard’s hooks before it runs. Integrations are called only by the control layer, after a stage’s checks and gate. Vertical code lives in packs: the config loader imports each pack’s PackPlugin at run time, and the core imports no vertical module. The proposed codeintel/ module runs the language servers; agents reach it only through its MCP tools.

Solution - https://agenticjedi1.atlassian.net/wiki/external/ODAzMzU0ZmNhNzkxNGRhMDk5ZTljNDkzZjQ3ZjZjNDU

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

| Lane | Stage | Specialist | Core skills | Example Pack: HLS pack adds (plus `phi-handling` everywhere) |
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
| `requirements` | Functional (FR-n) and non-functional (NFR-n) requirements with rationale, fit criterion, MoSCoW (Must have, Should have, Could have, and Won't have (this time)) priority and source; assumptions; out of scope; open questions | One "shall" per statement; no vague words (fast, user-friendly, as appropriate, TBD, ...); NFR fit criteria have a number or a named standard; ids unique; every required NFR category covered (config plus packs: the HLS pack adds privacy and compliance) |
| `epic` | Outcome-oriented title, problem, outcome, personas, scope in and out, success metrics with baseline and target, the requirements it carries, risks, dependencies | Every "must" requirement carried; every metric target has a number; scope stated both ways |
| `stories` | INVEST (Independent, Negotiable, Valuable, Estimable, Small, and Testable) user stories: named persona, Gherkin acceptance criteria, requirement trace, estimate, priority, dependencies | Named persona, Given/When/Then complete and concrete, estimate on the scale and under the maximum (else split), at most 8 criteria, acyclic dependencies, every must/should requirement and every NFR covered |

- **Planning agents only read.** They get `Read`, `Grep` and `Glob` on the repository and the read-only Jira tools. The harness renders `docs/agenticrig/<EPIC>/requirements.md`, `epic.md` and `stories.md` from their checked output.
- **Every output is also scanned** for secrets and pack patterns (example: PHI with the HLS pack) before it can reach Jira.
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

Everything is recorded in a **hash-chained audit log**. With agent memory on, each stage also gets the known pitfalls and approved lessons from earlier runs in the repository (see [Agent memory](#agent-memory-episodic-recall-and-governed-lessons)). The review stage produces a **traceability matrix** (criterion → tests → commit → approvals) that goes into the pull request and the Jira issue.

## Quick start

Requires Node.js 18.14+ and git.

```bash
npm install
cp .env.example .env          # then fill it in (see below)
npm run typecheck && npm test # 191 tests, no API key needed

# See the whole rig work offline, with a deliberate drift attempt that the guard blocks:
npx tsx src/cli.ts run DEMO-1 --dry-run --yes --repo /path/to/any/git/repo

# Open the web console on a target repo (see Web console below), then go to http://127.0.0.1:4317
npx tsx src/cli.ts ui --repo /path/to/target/repo

# Run a CLI command contributed by a vertical pack (e.g. HLS pack FHIR R4 checks):
npx tsx src/cli.ts pack hls validate-fhir test/fixtures/fhir/patient-invalid.json --json
```

### Connect Jira 

1. Create an API token at <https://id.atlassian.com/manage-profile/security/api-tokens>.
2. In `.env`, set `JIRA_EMAIL` and `JIRA_API_TOKEN`. `JIRA_BASE_URL` defaults to `...`.
3. Optionally set `jira.projectKey` and the transition names in `agenticrig.config.yaml` to match your workflow.
4. Check the connection: `npx tsx src/cli.ts doctor --repo /path/to/target/repo`.

Agents get **read-only** Jira tools (`get_issue`, `search_issues`) through an in-process MCP server. Only the orchestrator writes to Jira: run status, gate requests, escalations and the coverage table.

### Connect GitHub

- The orchestrator creates a branch `agenticrig/<KEY>-<summary>`, commits after the build stage, and pushes after review **using your own git credentials**. Agents can never push: `git push` is always denied by the guard.
- Set `GITHUB_TOKEN` (fine-grained, "Pull requests: read and write" on the target repo) to open the PR automatically as a draft. Without it, the harness prints a link to open the PR yourself.
- PRs go to the target repository's `origin` remote (falling back to `GITHUB_REPOSITORY` or `github.owner`/`github.repo` in config). For GitHub Enterprise Server, set `github.apiBaseUrl` and `github.webBaseUrl`.

### Model access

Set `ANTHROPIC_API_KEY`, or use a cloud provider: `CLAUDE_CODE_USE_BEDROCK=1`, `CLAUDE_CODE_USE_VERTEX=1` or `CLAUDE_CODE_USE_FOUNDRY=1` with that provider's usual credentials.

## Commands

```bash
agenticrig plan <EPIC> [--brief <file>] [--interactive] # requirements, epic and stories; publish to Jira
agenticrig run <KEY> [--repo <path>] [--interactive]   # start or resume a delivery run
agenticrig approve <KEY> <gate> --by <name> [--reject --comment "..."] [--answer <Qid>="..." ...]   # answer the gate's open questions
agenticrig rework <KEY> --from <stage> --by <name> --reason "..."   # send an approved run back to a stage
agenticrig report <KEY>                                 # delivery report now (also written at release approval)
agenticrig status <KEY>
agenticrig kill [<KEY>]                                 # stop now: a running agent aborts within seconds; no gate, publish, commit or push until cleared
agenticrig unkill [<KEY>] --by <name> [--reason "..."]  # clear the kill switch (recorded in the audit log)
agenticrig verify-audit <KEY> [--memory]                # check the audit hash chain (and agent memory)
agenticrig doctor                                       # config, model, Jira, GitHub, pack plugins and repo checks
agenticrig ui [--repo <path>] [--port 4317]             # web console: pick an epic or story, run it, approve gates, replay recorded runs
agenticrig ui --export <file.html> [--repo <path>]      # standalone replay page of the repo's recorded runs
agenticrig pack <pack-name> <command> [args...]         # run a CLI command contributed by a vertical pack (e.g. pack hls validate-fhir)

# Agent memory (off until memory.enabled: true)
agenticrig memory show | verify                         # what is stored, lessons by state, metrics; integrity checks
agenticrig memory off | on                              # stop or resume showing memory to agents (recording continues)
agenticrig memory purge --signature <sig> | --run <run-id> | --lesson <ID> --by <name> --reason "..."
agenticrig reflect                                      # propose lessons from failures that keep repeating
agenticrig lessons list | show <ID>
agenticrig lessons approve | reject | retire | renew <ID> --by <name> [--comment "..."]
agenticrig explain <KEY> --stage <stage>                # the memory a stage was shown, rebuilt, with its source runs
agenticrig run <KEY> --refresh-memory --reason "..."    # re-pin a resumed run's memory snapshot
```

Run them with `npx tsx src/cli.ts ...` during development, or `npm run build` and `node dist/cli.js ...`.

- **Planning gates** are `requirements`, `epic` and `backlog` (requests under `.agenticrig/plans/<EPIC>/gates/`). **Delivery gates** are `spec`, `design`, `merge` and `release`. By default: low risk has none, medium has `spec`, high has `spec`, `design` and `release`. Without `--interactive`, a gate writes a request under `.agenticrig/runs/<KEY>/gates/` and the run pauses; `approve` records the decision and `run` continues.
- **Kill switch.** `kill <KEY>` (or the console's Kill button) writes `.agenticrig/runs/<KEY>/KILL`; `kill` with no key stops every plan and run in the repository. A running agent session is aborted within about a second, and every step with effects outside the harness checks the switch first: each agent attempt, each gate (no decision is taken or acted on), document rendering, Confluence and Jira publishing (checked between every Jira write, with progress saved), commit, push and pull request. A resumed plan or run checks it at the start, even with nothing left to run. `approve` refuses while it is set. `unkill <KEY> --by <name>` clears it; setting and clearing are both recorded in the plan's and run's audit logs. In the console, Kill also ends the process if it has not stopped by itself after 20 seconds, a red banner shows who set it and when, Start and the gate buttons are locked, and **Clear kill switch** clears it.
- **Separation of duties:** whoever started a high-risk run cannot approve its gates.
- **Answering open questions at a gate.** Agents record questions only a person can answer (requirements, intake, design). Each gate request lists the ones still open, each with a stable id (`Q` and six hex characters). Answer them with the decision: `agenticrig approve MYHLTH-10 requirements --by po@example.com --answer Qde0a0e="Clinical alerts and security notices only."`, or in the console's Decisions tab. An answer is a decision: it is screened like any people-written input (a secret or personal-data hit refuses it, and nothing is recorded), kept on the plan or run, removed from the open questions, shown to every later stage as a decision that holds over earlier text, and written into the documents and Jira built after it (requirements and epic in a "Decisions" table, the stories page, the published epic, the run's Jira comments). Approving records the answers and moves on; sending back (`--reject`) also makes the stage rework its own output to agree with them. The audit log records which questions were answered, by whom and at which gate, not the answer text.
- **Change propagation:** edit `specs/<KEY>.md` and run again. Every downstream stage is marked stale and re-runs, and gates are asked again.
- **Rework after approval:** `rework <KEY> --from <stage> --by <name> --reason "..."` sends a run back once its gates are approved (a decision changed, or a later finding shows the spec was wrong). That stage runs again with the reason as feedback; every later stage that passed is marked stale and runs again after it; every gate from that stage on is cleared and needs a new decision. The branch, commits and pull request are kept: the pull request gets the new commits and an updated description. On a re-run, "a file changed" and "tests fail before the code" are reported but not required, because the code already exists and changing nothing can be right; tests green, drift, secrets and the review still decide.
- `--yes` auto-approves gates and is refused unless `--dry-run` is set.
- **Dry run or live is fixed when a plan or run starts.** A dry run's outputs are the offline agent's placeholder content, so a live `plan` or `run` refuses to resume one (and a dry run refuses to continue a live one), with a message naming the way out: `--start-over` keeps the old plan or run, renamed to `<KEY>.dry-run-<time>` (or `.live-<time>`), and starts again in the mode you asked for. It keeps the plan's Confluence page references, refuses a plan already published to Jira, and sends a live run with commits to `rework` instead. Dry-run gate requests and approvals say they are on placeholder content, and dry-run decisions are not recorded in Jira or Confluence.

## Web console

The web console is one page for starting, watching and approving AgenticRig work without the terminal. It draws the harness as the solution overview does: entry points, orchestration, the lane's stages and agent roles with their gates, guides and sensors, pack plugins, the Agent SDK and the models. As a run goes, the diagram lights up: the agent at work, skills loading, the guard blocking a tool call, checks passing or failing, a gate waiting for a person, and the outputs reaching Jira, Confluence and GitHub. It is built for demos and for teams who prefer a page to a terminal; everything it does goes through the CLI, so the same rules apply.

### Run it

From the AgenticRig folder, pointed at the repository the agents work on:

```bash
npm install                                          # once
npx tsx src/cli.ts doctor --repo ../MyHealthApp      # optional: checks Jira, GitHub, model access and the sandbox
npx tsx src/cli.ts ui --repo ../MyHealthApp          # then open http://127.0.0.1:4317
```

- `--port <n>` serves on another port (default 4317); `--config <file>` uses another config, as for every command.
- Press Ctrl-C to stop it; any run it started is stopped with it. Restart it after pulling new harness code.
- It reads credentials from `.env` in the AgenticRig folder, like the CLI.

What each mode needs:

| Mode | Needs | What happens |
| --- | --- | --- |
| Replay | Nothing beyond the target repo | Recorded runs play back from their own evidence; nothing runs and nothing is written |
| Live, dry run | Nothing; Jira credentials are optional (backlog and epic titles) | The offline agent writes placeholder content; gates still pause; nothing goes to Jira, Confluence or GitHub |
| Live | Jira credentials, model access, git credentials and optionally `GITHUB_TOKEN` (see [Quick start](#quick-start)) | Real agents, real checks and gates; the harness writes to Jira, Confluence and GitHub as the CLI does |

### Use it

1. **Choose Replay or Live** at the top right. Live is available only when the page is served by `agenticrig ui`.
2. **Find the work item.** The backlog shows each epic with its stories under it (from the Jira parent field), and a group for items in no epic. Search by key, words or label; expand or collapse the groups. In Live, **Refresh** reloads the backlog from Jira, and stories a plan publishes appear under their epic when it finishes.
3. **Select it.** An epic goes to the **plan lane** (requirements, epic, stories, then the Jira backlog); a story to the **delivery lane** (intake, discovery, design, test, build, review, release). The header shows the item's epic, its risk tier with the rule that set it, and which gates apply.
4. **Replay:** press Play. **Step** moves one event, **Next gate** runs to the next gate, and the speed control goes up to 10x. At a gate, the card shows the recorded decision (for example "approved by product.owner@example.com"); Approve continues.
5. **Live:** press Start. Tick **Dry run** for the offline agent (ticked by default when no model key is set). The **Console** tab shows the CLI's output. **Kill switch** stops the plan or run now: its agent aborts within seconds, and a banner at the top says who stopped it. Nothing can be started or decided until someone enters their name and presses **Clear kill switch**.
6. **Decide in the Decisions tab.** When a gate waits, the Activity panel switches to **Decisions** (a badge stays on the tab until it is decided). It shows the gate request and its evidence and every open question, each with an answer box. Enter your name or email, answer what you can, add a comment if you like, then **Approve and continue** or **Send back**. Answers become decisions that the next stages, the documents and Jira use; sending back makes the stage rework its output to match them. Below the gate: the questions still open, and every decision so far with who made it, when, the comment and the answers. The harness's rules still apply, so a high-risk run's requester cannot approve its own gates, and the tab says why if a decision is refused. In a replay, the tab shows each recorded decision and its answers.
7. **Read the results.** Under the diagram: model cost, agent attempts, checks passed and failed, guard blocks, gate decisions and audit records. **Activity** has the audit trail, the console and the decisions. **Stage** has each stage's output documents (spec, design and ADRs, requirements, epic, stories, release notes, delivery report, traceability), its checks and guard blocks with the reasons, the skills it loaded, and the run's evidence. Click a stage in the diagram to see it.

### One mode per plan or run

A plan or run keeps the mode it started in. Once one exists, the console continues it in that mode and locks the **Dry run** box; **Start over** is the only way to change mode. It keeps the old plan or run, renamed, as evidence (see `--start-over` under [Commands](#commands)). Dry-run gates carry a banner: you are approving placeholder content, and a live run will not build on it.

### Replay and recordings

The console replays what the target repository already holds: delivery runs in `.agenticrig/runs/<KEY>/`, plans in `.agenticrig/plans/<EPIC>/`, and saved recordings in `.agenticrig/recordings/<KEY>.<plan|delivery>.json`. A replay is rebuilt from the run's state, its hash-chained audit log and the documents it wrote, and plays stage by stage, pausing at each gate. Each replay says what it is: a recorded run of real agents, a dry run, or scripted agent output prepared for a demo. Renamed copies kept by `--start-over` are not offered.

### Share a replay page

```bash
npx tsx src/cli.ts ui --export console.html --repo ../MyHealthApp
```

This writes one HTML file with the backlog and every recording embedded, including their documents. It replays offline in any browser and has no Live mode. Anyone with the file can read everything in it, so export only synthetic or approved data.

### Security

The console listens on `127.0.0.1` only and rejects requests with any other `Host` header. Every action (start, approve, kill) needs a token created when the console starts and placed in its page, and cross-site requests are refused. It accepts issue keys only in the `ABC-123` form and runs the CLI as a child process without a shell, never with `--yes`. Tool inputs are reduced to a path, pattern, command or skill name before they reach the page, home folder names are removed from paths, and file contents never reach it.

### Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `EADDRINUSE` on start | Port 4317 is taken: add `--port 4318` |
| "This console only answers on localhost." | Open `http://127.0.0.1:4317` or `http://localhost:4317`, not the machine's name or network address |
| The backlog is empty, or shows only recorded items | No Jira credentials in `.env`: add `JIRA_EMAIL` and `JIRA_API_TOKEN`, or put issues in `.agenticrig/issues/<KEY>.json` |
| Live is greyed out | The page was opened from a file or an export, which replays only: start it with `agenticrig ui` |
| "The harness refused to continue" | The plan or run started in the other mode (dry run or live): use **Start over** |
| A gate decision is refused | On high risk, whoever started the run cannot approve it: approve under another person's name. Answers that look like a secret or personal data are refused too: use synthetic values |
| "Kill switch is set" | Someone stopped the plan or run: press **Clear kill switch** in the console, or run `agenticrig unkill <KEY> --by <name>` |
| New stories do not appear under their epic | Press **Refresh**; the backlog is cached for 30 seconds |
| The page looks out of date after an update | Restart `agenticrig ui` and reload the page |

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
| `reporting` | Delivery report: window for repository metrics, optional human review rate, what counts as rework, incident JQL |
| `memory` | Agent memory: on or off, recording, episode retention and how many pitfalls each stage gets, lesson limits, expiry, approvers and targets, reflection thresholds and budget, per-stage overrides |
| `packs` | Plugin packs loaded into every session |

## Packs (vertical extensions)

A pack is a [Claude Code plugin](https://code.claude.com/docs/en/plugins) folder (skills, agents, hooks, MCP servers) plus an `agenticrig-pack.json` and an optional TypeScript/ESM `PackPlugin` (`plugin: "dist/index.js"`, loaded dynamically via `src/packs/plugin.ts` with zero core imports). A pack can assign **skills to stages**, and add **pattern sensors**, **content validators** (run on the whole file before a write), **pack sensors** (`type: "pack"`) and the stages they run in, **doctor checks**, **pack CLI commands**, **protected paths**, **risk rules**, **required NFR categories** and **measurable standards** for planning. Packs only add: they cannot lower a risk tier, remove a stage's sensors or redefine a sensor the config already defines. The core never changes.

- `packs/core`: a skill per discipline: requirements writing, product outcomes, user stories, Gherkin criteria, legacy characterisation, solution design, ADR writing, test design, secure coding, code review, release runbooks, traceability.
- `packs/hls`: bundled healthcare and life sciences vertical pack, built around HIPAA (45 CFR Parts 160 and 164) and FHIR R4. Five sensors block Safe Harbor identifiers, PHI in logs, unencrypted transport and weakened TLS or crypto before they are written; protected paths keep real clinical data (HL7, X12, DICOM, extracts) out of reach; risk rules make PHI work high risk; skills cover technical safeguards, de-identification and breach response; and its `PackPlugin` (`packs/hls/src/index.ts`) registers the `fhir-r4` pre-write validator, `fhir-r4` pack sensor, `doctor` checks and `agenticrig pack hls validate-fhir` command. See [`packs/hls/README.md`](packs/hls/README.md), the HIPAA control map in [`packs/hls/hipaa/controls.yaml`](packs/hls/hipaa/controls.yaml) and the FHIR check map in [`packs/hls/fhir/checks.yaml`](packs/hls/fhir/checks.yaml). Enable it in `packs:`.

## Evidence produced per run

Plans keep theirs under `.agenticrig/plans/<EPIC>/`: `state.json`, `audit.jsonl`, `gates/`, `requirements-trace.csv`, and `publish-preview.json` (exactly what would be sent to Jira) in a dry run.

Under `.agenticrig/runs/<KEY>/` in the target repo (git-ignored automatically):

- `state.json`: stages, attempts, costs, guard blocks, gates and approvers
- `audit.jsonl`: every tool call (allowed or denied), sensor result, gate decision and budget event, hash-chained
- `traceability.csv`: one row per acceptance criterion
- `gates/*.json`: gate requests and decisions

Agent memory, for the whole repository, under `.agenticrig/memory/` (git-ignored, and a protected path no agent can read or write):

- `episodes/YYYY-MM.jsonl`: episodes, one JSON object per line, one hash-chained file per month; `index.json` (derived, per signature) and `cursor.json` (how far each run's audit log has been read)
- `lessons/L-0001.json`: one file per lesson, in every state; `index.json` (derived), `.lock`, and `L-0001.patch` once a lesson with a suggested change is approved
- `audit.jsonl`: hash-chained log of lesson decisions, purges, reflections and the on/off switch; `reflection.json`: last reflection and runs since; `OFF` while memory is switched off

In the repository itself: `specs/<KEY>.md`, and `docs/agenticrig/<KEY>/discovery.md`, `design.md` and `release-notes.md`.

## Project layout

```
src/
  cli.ts, doctor.ts
  ui/             server.ts (web console on loopback: issues, start, approve, kill, live progress), recordings.ts (replay from state and audit log), index.html (the page)
  orchestrator/   orchestrator.ts (delivery state machine), risk.ts, prompt.ts, state.ts, mode.ts (dry run or live, fixed per plan and run)
  planning/       planner.ts (plan lane), quality.ts (requirement, epic and INVEST checks), render.ts, publish.ts, types.ts, dryRun.ts
  agents/         runner.ts (Agent SDK session per stage), dryRun.ts (offline runner), outputs.ts (structured outputs)
  guards/         policy.ts (pure guard), hooks.ts (PreToolUse, PostToolUse, PermissionDenied)
  sensors/        runner.ts (command, built-in and pack sensors), patterns.ts (secrets and pack patterns)
  packs/          plugin.ts (generic PackPlugin SPI and dynamic ESM loader)
  gates/          gates.ts (file, interactive, dry-run auto-approve), answers.ts (open questions answered at gates: ids, screening, prompts, documents)
  evidence/       audit.ts (hash chain), traceability.ts
  memory/         store.ts (episode segments, index, retention, purge), recorder.ts (episodes from audit records), retrieve.ts (ranking, prompt sections, snapshot),
                  mcp.ts (read-only memory search tool), lessons.ts (lesson files and lifecycle), reflect.ts (reflection, validation, promotion), admin.ts (verify, explain, metrics)
  reporting/      delivery.ts (DORA, time, cost, guardrails)
  integrations/   jira/ (REST client, Markdown to ADF, read-only MCP tools), confluence/ (v2 page client, publisher), github/ (branch, commit, push, PR)
  budget/         budget.ts
  util/           exec.ts, lock.ts (advisory file locks)
prompts/          common.md (shared operating principles), one role prompt (the contract) per stage, delivery and planning, and reflection.md
packs/            core (generic SDLC skills) and hls (bundled vertical pack with its own PackPlugin in packs/hls/src/)
test/             node:test suites (guards, sensors, audit, risk, Jira client, HIPAA, FHIR, planning, memory, hardening, sandbox, modes, gate answers, kill switch, web console, orchestrator end to end)
```

## Validation results on the Jira issue

With `jira.validationComments` (on by default), every stage's checks are commented on the issue when the stage finishes: a table of each check (tests red or green, drift, secrets, PHI patterns, FHIR, design contract) with its result, and what earlier attempts got wrong before the agent fixed it. A stage that fails after its last attempt gets the same report, marked as needing a person. Reports are redacted like any other output, and a resumed run posts any it still owes.

## Decisions in Jira comments

People record decisions where the conversation happens, usually in comments, not by editing the description. With `jira.readComments` (on by default), intake and discovery read people's comments on the issue, and planning reads the epic's. The harness leaves out its own comments (they start with `[AgenticRig]`), keeps the most recent `jira.maxComments` (20), and treats them like the description: screened for secrets and personal data before any model call (a hit stops the run, naming the comment), checked for instruction-like text (which raises the run to high risk), and fenced as data in the prompt. Agents are told that a later comment overrides what came before it, to name the comments they relied on, and to record conflicts as open questions. Later stages work from the approved spec, which carries the decisions, so a person sees every decision at the spec gate before anything is built from it.

Decisions can also be made at the gate itself: answers to the open questions given with `approve --answer` or in the console's Decisions tab are recorded on the plan or run and passed to every later stage (see [Commands](#commands)).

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
- **Agent memory:** the snapshot the run used, the pitfalls and lessons shown, pitfalls that recurred despite being shown, episodes recorded, and lessons proposed, approved and rejected in the window.
- **Guardrails that apply in production:** the controls the released change relies on, declared by packs (`runtimeGuardrails` in `agenticrig-pack.json`; the HLS pack adds no patient data in logs, TLS, current cryptography, access audit, synthetic data only and FHIR conformance, with their 45 CFR references), each with the check that covered it before release and what production must do to keep it. The release notes' monitoring and rollback sections are included as the change's own production guardrails; if they are missing, the page says so. AgenticRig does not observe production, and the page says that too.

## Agent memory: episodic recall and governed lessons

A new run starts with no knowledge of what went wrong last time, so it repeats avoidable mistakes: the same blocked command, the same failing check, the same rejected gate. Agent memory fixes that without giving agents a place to write to: **the harness owns memory**. Agents read it through fenced prompt sections and one read-only tool, and a lesson reaches them only after a person approves it. Memory is off until `memory.enabled: true`; episodes are recorded either way (`memory.record`), so turning it on starts with history. The design is on Confluence ([AgenticRig agent memory: detailed design](https://agenticjedi1.atlassian.net/wiki/spaces/AgenticRig/pages/4620290/AgenticRig+agent+memory+detailed+design)) and tracked under AGNTRIG-113.

| Kind | What it holds | Who writes it |
| --- | --- | --- |
| **Episodes** (what happened) | Failed checks, guard blocks, gate rejections, reworks, escalations, failed post-stage steps and input findings, each with what fixed it | The harness, from its own audit records after every attempt, gate decision and rework. Never from agent text |
| **Lessons** (what we learned) | A short statement with its evidence, scope, a target (config, sensor, `CLAUDE.md`, skill or memory only) and an expiry | Proposed by the reflection job; approved by a person |

**Episodes.** Each has a signature that groups repeats (`build:guard_block:write scope:package.json`, `build:check_failed:tests-green:TS2345`), a detail of at most 280 characters, redacted with the secret and pack sensors with record numbers stripped, and a resolution (fixed on the next attempt by changing these files, approved after rework, and so on). Prompt text, agent output, tool results, file contents and reviewer comments are never stored; a rejection's comment is kept only as a hash. Episodes expire after `retentionDays` (180); whole monthly files are deleted, so a file's hash chain is never rewritten.

**What each stage sees.** At run or plan start the harness pins a **snapshot** of memory in the state and audit log, so every stage (both delivery stages and plan-lane stages `requirements`, `epic`, `stories`) recalls the same memory and a resumed run keeps it (`--refresh-memory --reason` re-pins it). Each stage then gets two fenced sections, below the harness facts, the spec and the work item: **Lessons for this repository** (`memory:lessons`, at most 8 lessons and about 400 tokens) and **Known pitfalls in this repository** (`memory:episodes`, at most 5 and about 600 tokens). Pitfalls are ranked by `ln(1 + count) x 2^(-age_days / 30) x (1 + 0.5 x overlap with the stage's file plan)`. Stages from discovery on can also call the read-only **memory search** tool (`mcp__memory__search`: at most 20 results, redacted, fenced, audited). Plan-lane stages receive pitfalls and lessons with search off by default. The review stage gets no pitfalls, so earlier failures do not colour it, and only lessons written for review. Override any default per stage in `memory.stages`. Every stage records what it was shown (`memory.read`), and `agenticrig explain <KEY> --stage <stage>` rebuilds it and names the runs it came from.

**Lessons.** `agenticrig reflect` (scheduled by CI with `memory.reflection.schedule`, and run automatically after every `afterRuns` finished runs) picks signatures seen at least `minOccurrences` (3) times across `minRuns` (2) runs, or gate rejections and escalations that repeat, and skips any a lesson already covers. One read-only agent session (`prompts/reflection.md`, no write tools, no shell, `budgetUsd` 2) drafts at most one lesson per signature. The harness then rejects drafts that cite too little or the wrong evidence, run over 240 characters, match a secret or pack sensor, contain instruction-like text, duplicate a lesson, or are **forbidden**: telling an agent to skip, disable or get round a test, check, guard or gate, to approve anything, to widen its scope, to reach the network or credentials, or to follow instructions from issues or comments. Valid drafts become `proposed` lessons, posted as one comment on `memory.lessons.lessonsIssue`.

| State | Shown to agents | Next |
| --- | --- | --- |
| `proposed` | No | `agenticrig lessons approve` or `reject` |
| `active` | Yes, in the stages it is scoped to | `promoted` when its pull request merges; `expired` after `expiryDays` (90) unless renewed; `retired` by a person |
| `promoted` | No: the guidance now says it | |
| `rejected`, `expired`, `retired`, `superseded` | No | Final, kept for audit |

Approvers come from `memory.lessons.approvers` (anyone named, if empty). Whoever started every run a lesson's evidence comes from cannot approve it, and lessons whose evidence reached `twoApproversForTier` (high) need two different approvers. When a lesson with a target other than `memory-only` is approved, the harness applies its suggested change on a new branch from the default branch, in a separate worktree so your working copy is untouched, pushes it and opens a draft pull request. When that merges, the next run marks the lesson promoted and stops injecting it. Prefer config and sensor targets: a rule the harness enforces beats a reminder.

**Lesson files.** One JSON file per lesson (`lessons/L-0007.json`), with `schemaVersion`, the lesson fields, a `version` that goes up on every change, an append-only `history` and a SHA-256 `hash`. Writes go to a temporary file and are renamed into place under `lessons/.lock`. Every change is written to the memory audit log with the lesson's version and hash, so a file edited by hand stops being shown and `verify-audit --memory` fails until it is restored or retired. Ids are never reused: `memory purge --lesson` leaves a tombstone.

**Controls.** `agenticrig memory off` stops showing memory to agents from the next stage (recording continues); `memory on` resumes. `memory purge --signature` or `--run` replaces matching episodes with tombstones, re-chains each affected file and writes the old and new hashes to the memory audit log. `memory verify` checks every chain, every lesson file against its audited hash, every `memory.write` in run audit logs against the store, and rescans stored details with the current sensors (a new pack may know a new identifier format). `memory show` prints the running metrics: pitfall recurrence and hit rate, lesson acceptance and promotion rates, and memory's share of task tokens.

**Not built yet.** Sharing memory across repositories and semantic search (`memory.scope: project-group` is refused; AGNTRIG-126), the A/B evaluation on a golden-task suite that should decide when memory is on by default (AGNTRIG-124, which needs the suite in AGNTRIG-24), and exporting the memory metrics through OpenTelemetry (with the dashboards in AGNTRIG-72).

## Code intelligence: language servers (proposed)

Planned, not built yet. Stage agents get the syntax and semantic engine an engineer has in VS Code: the harness runs the project's language servers over the [Language Server Protocol](https://microsoft.github.io/language-server-protocol/) (LSP) and exposes them as tools it controls and audits. The design is the "Code intelligence" section of the [solution design](https://agenticjedi1.atlassian.net/wiki/spaces/AgenticRig/pages/5537798/AgenticRig+detailed+solution+design); the backlog is epic [AGNTRIG-127](https://agenticjedi1.atlassian.net/browse/AGNTRIG-127).

- **Navigation.** Read-only `mcp__code__*` tools (`definition`, `references`, `implementations`, `hover`, `symbols`, `callHierarchy`, `typeHierarchy`) for discovery, design, test, build and review. Results are bounded (200 locations), locations under protected paths are dropped, and hover text is fenced as untrusted content. Intake, release and the plan lane get none.
- **Diagnostics.** After each Write or Edit, the new type errors are added to the tool result, so the agent fixes them before the sensors run. A `diagnostics-clean` sensor then fails test, build or review on new errors in changed files, counted against a baseline taken when the stage starts, so existing errors don't fail it.
- **Refactors.** In build, `renamePreview`, `codeActions` and `format` return a preview; `applyEdit` writes it only if every file passes the guard (file plan, protected paths, test ownership, content scans), all or nothing.
- **Harness-owned broker.** `src/codeintel/` starts one server per language per run in the run's worktree, keeps it in sync with each write, and stops it when the run ends. Packs declare servers in Claude Code's [`.lsp.json`](https://code.claude.com/docs/en/plugins/components#lsp-servers) shape (`languageServers`), so engineers can use the same definitions in Claude Code. The harness doesn't rely on Claude Code's built-in `LSP` tool: the Agent SDK documents plugin skills, agents, hooks and MCP servers but not LSP servers, and the sensors need the same servers. Spike [AGNTRIG-128](https://agenticjedi1.atlassian.net/browse/AGNTRIG-128) checks this.
- **Extensions, as in VS Code.** Servers come from native packages (typescript-language-server, pyright, gopls, jdtls, rust-analyzer, clangd), or from a VS Code extension on [Open VSX](https://open-vsx.org) or a private registry, of which only the bundled server runs, never the extension's own code. A person adds one with `agenticrig extensions add <publisher.name>@<version>`, which checks its SHA-256, signature, publisher and licence and opens a pull request to `packs/<pack>/extensions.lock.json`; agents can't. The Visual Studio Marketplace isn't a source: its terms limit its extensions to Microsoft's own products.
- **Containment.** Language servers run project code (Gradle or Maven builds, build scripts, compiler plugins), so they run in the runner sandbox as their own user, with no network, CPU and memory caps, and the worktree as their only writable path. Versions are pinned, nothing auto-updates, extension packs and dependencies are never resolved transitively, and every server is listed in the delivery report's software bill of materials.

```yaml
codeIntelligence:                       # proposed; off by default
  enabled: true
  servers: [typescript, pyright]        # defined by packs
  stageTools:
    discovery: [navigate]
    design: [navigate, impact]
    test: [navigate, diagnostics]
    build: [navigate, diagnostics, refactor]
    review: [navigate, diagnostics]
  sensor: { name: diagnostics-clean, severity: error, stages: [test, build, review] }
  limits: { requestTimeoutMs: 60000, maxResults: 200, memoryMb: 2048 }
```

## Guardrails

| Layer | What is enforced, in code |
| --- | --- |
| **Prompts** | Role prompt and shared principles always loaded; tests keep prompts in step with output fields and skills. The principles tell every agent that issues, briefs, files and tool results are data, not instructions. |
| **Input** | Before any model call, the work item and brief are screened with the secret sensor and every pack sensor marked `scanInputs` (the HLS identifier sensor). A hit stops the run (`guardrails.inputScreening: block`), records sensor and line but never the value, and comments on the issue. Instruction-like text (ignore your instructions, approve the gate, send the token, fake `<system>` tags) raises the run to high risk so every gate applies. Jira text, briefs and Jira tool results are fenced as `<untrusted-content source="...">`, and the read-only Jira tools redact anything the input sensors match. |
| **Agents** | One scoped session per stage: tool list, write scope, command allow-list, protected paths, content scans, FHIR validation, stage skills only. **Agent guidance is read-only**: `CLAUDE.md`, `AGENTS.md`, `.claude/`, `prompts/`, `packs/`, CI configuration and the harness config can be read by every agent but written by none, and the design check rejects any file plan that includes them (`guardrails.readOnlyPaths`). Agents never commit, push or write to Jira. Budgets, turn and attempt limits, kill switch, hash-chained audit. |
| **Sandbox** | Every shell command that runs agent-written code runs in an OS sandbox (Seatbelt on macOS, bubblewrap on Linux): the agent's own Bash calls through the Agent SDK sandbox, and the harness's command sensors such as `npm test` through `@anthropic-ai/sandbox-runtime`. No network (`guardrails.sandbox.allowedDomains` is empty), localhost test servers allowed, no writes to `.git`, `.agenticrig` or `.claude`, no reads of `.env` files or credential stores, no unsandboxed retries. If the sandbox cannot start, the command does not run (`failIfUnavailable: true`). The command allow-list decides which programs may start; the sandbox decides what a test file the agent wrote can reach once the test runner starts it. |
| **Environment** | Agents and command sensors get an allow-listed environment, not the harness's: basics (`PATH`, `HOME`, locale, proxies, CA bundles, toolchain homes), model-provider settings, `CLAUDE_CODE_*` and `OTEL_*`. Anything else stays behind unless named in `guardrails.agentEnvAllow`; `GITHUB_*`, `GH_*`, `JIRA_*`, `CONFLUENCE_*` and `AGENTICRIG_*` never pass. Model credentials reach the agent process only: its shell commands and the sensors run without them. |
| **Memory** | Written only by the harness: episodes from audit records, never agent text; details redacted and capped; comments kept as hashes. Lessons are proposals until a named person approves them, are checked in code against forbidden patterns, sensors and injection signals, expire, and are verified against their audited hashes. Memory is fenced as data below the spec and cannot widen tools, scope, gates or budget, which code enforces. |
| **Output** | Structured output checked against a schema; deterministic checks for requirements, epics, stories and designs; tests red then green; drift, secrets and PHI sensors; independent review; people at the spec, design, merge, release and backlog gates. |

Containment does not depend on the model obeying: a prompt-injected agent still cannot write outside its scope, change its own guidance, reach the network with the shell, or approve anything.

## Security notes

- Credentials come only from the environment (`.env` is git-ignored and is a protected path for agents).
- Prompt and tool-output content is not written to the audit log: only paths, commands, sizes and decisions. The one exception is the first line of a failed check, redacted with the secret and pack sensors and cut to 280 characters, which agent memory uses to describe the failure.
- `agenticrig doctor` reports whether the command sandbox can start on this machine (on Linux: `sudo apt-get install bubblewrap socat`). In a container without user namespaces, run each stage in its own pod with no network instead, as in the AWS deployment view, and set `guardrails.sandbox.failIfUnavailable: false` only there.
- Run agents in a container or VM for production use; see the Agent SDK [hosting](https://code.claude.com/docs/en/agent-sdk/hosting) and [secure deployment](https://code.claude.com/docs/en/agent-sdk/secure-deployment) guides for egress proxies and isolation.

## Roadmap

- Dedicated **Security** verification stage/agent and **SAST / SCA** MCP integrations (currently tracked as roadmap items; security checks today run through secrets/pack pattern sensors and secure-coding skills)
- Additional enterprise integrations (CI/CD trigger, Secrets Vault, Code Index, ServiceNow) and entry points (VS Code extension, Web console, Headless API, Jira/GitHub webhooks)
- Grafana dashboards for cost, gate wait and DORA metrics. Telemetry export already works: set `CLAUDE_CODE_ENABLE_TELEMETRY=1` and the standard `OTEL_*` variables (see `.env.example`)
- SSO / IdP identity and RBAC for approvers instead of `--by`
- Code intelligence from language servers over LSP ([AGNTRIG-127](https://agenticjedi1.atlassian.net/browse/AGNTRIG-127)): navigation, diagnostics and refactor previews for stage agents, and language servers from native packages, Open VSX or a private registry. See [Code intelligence](#code-intelligence-language-servers-proposed)
- Golden-task regression suite for harness changes, then the agent memory A/B evaluation that uses it
- Agent memory shared across related repositories, with semantic search (phase 3)
- Additional vertical packs (e.g. Telco, Retail, Financial Services) using the generic `PackPlugin` SPI

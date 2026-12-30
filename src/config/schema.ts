import { z } from "zod";

/** Risk tiers drive which human gates and sensors apply. */
export const RiskTier = z.enum(["low", "medium", "high"]);
export type RiskTier = z.infer<typeof RiskTier>;

export const StageId = z.enum(["intake", "discovery", "design", "test", "build", "review", "release"]);
export type StageId = z.infer<typeof StageId>;

export const GateId = z.enum(["spec", "design", "merge", "release", "requirements", "epic", "backlog"]);
export type GateId = z.infer<typeof GateId>;

/** A sensor is a deterministic check that runs after an agent acts. */
export const SensorDef = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("command"),
    command: z.string(),
    /** "pass" = exit code 0 expected; "fail" = non-zero expected (red phase of TDD). */
    expect: z.enum(["pass", "fail"]).default("pass"),
    optional: z.boolean().default(false),
    timeoutSec: z.number().int().positive().default(600),
  }),
  z.object({
    type: z.literal("builtin"),
    name: z.enum(["secrets", "drift", "file-exists", "patterns", "progress"]),
    /** For file-exists: path template, {issue} is replaced with the issue key. */
    path: z.string().optional(),
    /** Optional sensors report but never fail the stage. */
    optional: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("pack"),
    /** Name of a sensor registered by an enabled vertical pack plugin. */
    name: z.string(),
    /** Pack-specific sensor options (e.g. schema/profile URLs or implementation guides). */
    options: z.record(z.string(), z.unknown()).default({}),
    /** Optional sensors report but never fail the stage. */
    optional: z.boolean().optional(),
  }),
]);
export type SensorDef = z.infer<typeof SensorDef>;

export const StageDef = z.object({
  id: StageId,
  /** Prompt file under prompts/ (or absolute path). */
  prompt: z.string(),
  description: z.string(),
  model: z.string().optional(),
  /** Built-in tools this stage's agent may use. Least privilege per stage. */
  tools: z.array(z.string()),
  /** Globs the agent may write to. Empty = read-only stage. {issue} is replaced. */
  writeScope: z.array(z.string()).default([]),
  /** Bash command prefixes the agent may run. Empty = no Bash. */
  bashAllow: z.array(z.string()).default([]),
  /** Sensors run by the orchestrator after the agent finishes, in order. */
  sensors: z.array(z.string()).default([]),
  /** Gate checked after the stage succeeds, if the issue's risk tier requires it. */
  gate: GateId.optional(),
  maxTurns: z.number().int().positive().default(25),
  /** Stage can be skipped entirely for these tiers (e.g. release for low risk). */
  skipForTiers: z.array(RiskTier).default([]),
  /** Extra skills this stage's agent may load, on top of what packs assign. Skill directory names. */
  skills: z.array(z.string()).default([]),
});
export type StageDef = z.infer<typeof StageDef>;

export const RiskRule = z.object({
  tier: RiskTier,
  whenLabels: z.array(z.string()).default([]),
  whenComponents: z.array(z.string()).default([]),
  whenIssueTypes: z.array(z.string()).default([]),
  whenSummaryMatches: z.string().optional(),
});
export type RiskRule = z.infer<typeof RiskRule>;

/** Planning stages: from an epic to requirements, an enhanced epic and user stories. */
export const PlanStageId = z.enum(["requirements", "epic", "stories"]);
export type PlanStageId = z.infer<typeof PlanStageId>;

export const PlanningConfig = z.object({
  /** Role prompts per planning stage (resolved in the target repo first, then the harness). */
  prompts: z.object({
    requirements: z.string().default("prompts/requirements.md"),
    epic: z.string().default("prompts/epic.md"),
    stories: z.string().default("prompts/stories.md"),
  }).default({ requirements: "prompts/requirements.md", epic: "prompts/epic.md", stories: "prompts/stories.md" }),
  model: z.string().optional(),
  maxTurns: z.number().int().positive().default(30),
  /** Gates by risk tier. The backlog gate before anything is written to Jira always applies. */
  gates: z.record(RiskTier, z.array(z.enum(["requirements", "epic"]))).default({ low: [], medium: ["requirements"], high: ["requirements", "epic"] }),
  /** Non-functional categories every requirements set must cover. Packs can add to this. */
  requiredNfrCategories: z.array(z.string()).default(["security", "performance", "availability", "observability"]),
  /** Named standards accepted as measurable NFR fit criteria on top of core defaults. Packs can add to this. */
  measurableStandards: z.array(z.string()).default([]),
  storyPointScale: z.array(z.number().int().positive()).default([1, 2, 3, 5, 8, 13]),
  /** Stories estimated above this must be split. */
  maxStoryPoints: z.number().int().positive().default(8),
  maxCriteriaPerStory: z.number().int().positive().default(8),
  /** Extra words the ambiguity check rejects, on top of the built-in list. */
  vagueTerms: z.array(z.string()).default([]),
  storyIssueType: z.string().default("Story"),
  /** "description": rewrite the epic description (the original is kept at the end). "comment": post it as a comment. */
  epicUpdate: z.enum(["description", "comment"]).default("description"),
  /** Also replace the epic summary with the proposed title. */
  renameEpic: z.boolean().default(false),
  dependencyLinkType: z.string().default("Blocks"),
  /** Jira custom field for story points (ids differ per site), e.g. customfield_10016. */
  storyPointsField: z.string().optional(),
  labels: z.array(z.string()).default(["agenticrig"]),
  /** Extra skills per planning stage, on top of what packs assign. */
  skills: z.partialRecord(PlanStageId, z.array(z.string())).default({}),
});
export type PlanningConfig = z.infer<typeof PlanningConfig>;

/** OS sandbox for shell commands that run agent-written code (agent Bash calls and command sensors). */
export const SandboxConfig = z.object({
  enabled: z.boolean().default(true),
  /** Refuse to run a command when the sandbox cannot start (missing bubblewrap or socat, unsupported platform). */
  failIfUnavailable: z.boolean().default(true),
  /** Hosts sandboxed commands may reach. Empty: no network. Every host listed is a possible way out for data. */
  allowedDomains: z.array(z.string()).default([]),
  /** Listening sockets on localhost, for test servers. */
  allowLocalBinding: z.boolean().default(true),
  /** Extra files or folders sandboxed commands may not read (credential stores and .env files are hidden already). */
  denyRead: z.array(z.string()).default([]),
});
export type SandboxConfig = z.infer<typeof SandboxConfig>;

export const Guardrails = z.object({
  /**
   * Screen the work item and brief for secrets and personal data before any model sees them.
   * block: stop before the first stage; warn: log and continue; off: no screening.
   */
  inputScreening: z.enum(["block", "warn", "off"]).default("block"),
  /** Raise the run to high risk (every gate) when the input contains instruction-like text. */
  raiseRiskOnInjectionSignals: z.boolean().default(true),
  /**
   * Agent guidance and pipeline configuration: every agent may read these, none may write them,
   * and the design's file plan may not include them. A person changes them through a normal review.
   */
  readOnlyPaths: z.array(z.string()).default([
    "CLAUDE.md", "**/CLAUDE.md", "AGENTS.md", "**/AGENTS.md", ".claude/**",
    "prompts/**", "packs/**", "agenticrig.config.yaml",
    ".github/**", ".gitlab-ci.yml", "Jenkinsfile", "azure-pipelines.yml", "CODEOWNERS",
  ]),
  /** Added to readOnlyPaths without restating the defaults, e.g. seed data that agents read but a person changes. */
  additionalReadOnlyPaths: z.array(z.string()).default([]),
  sandbox: SandboxConfig.default(SandboxConfig.parse({})),
  /**
   * Agents and command sensors get an allow-listed environment (see src/guards/env.ts). Name extra variables
   * a toolchain needs here. GITHUB_*, GH_*, JIRA_*, CONFLUENCE_* and AGENTICRIG_* are refused even if listed.
   */
  agentEnvAllow: z.array(z.string()).default([]),
});

/** Living documentation in Confluence, written by the harness (never by agents) as stages pass. */
export const ConfluenceConfig = z.object({
  enabled: z.boolean().default(false),
  /** Defaults to jira.baseUrl: Jira and Confluence share an Atlassian site. */
  baseUrl: z.string().url().optional(),
  /** Space key from the space URL, e.g. ENG for /wiki/spaces/ENG. */
  spaceKey: z.string(),
  /** Page that epic pages go under, and story pages without an epic page. Defaults to the space home page. */
  parentPageId: z.string().optional(),
  /** Where ADR pages go. Default: under the story's solution design page. Set a page id to keep one ADR log for the space. */
  adrParentPageId: z.string().optional(),
  /** Put before "ADR-0001: ..." when several repositories share one space, e.g. "order-service". */
  adrTitlePrefix: z.string().optional(),
  /** Which pages to keep. */
  pages: z.object({
    epic: z.boolean().default(true),
    stories: z.boolean().default(true),
    story: z.boolean().default(true),
    discovery: z.boolean().default(true),
    design: z.boolean().default(true),
    adr: z.boolean().default(true),
    /** Delivery report (DORA metrics, time and cost), published when the release gate is approved. */
    report: z.boolean().default(true),
  }).default({ epic: true, stories: true, story: true, discovery: true, design: true, adr: true, report: true }),
});
export type ConfluenceConfig = z.infer<typeof ConfluenceConfig>;

/** Delivery report written at release approval: DORA metrics plus end-to-end time and cost. */
export const ReportingConfig = z.object({
  deliveryReport: z.boolean().default(true),
  /** Window for repository metrics (deployment frequency, median lead time, rates). */
  windowDays: z.number().int().min(1).max(365).default(30),
  /** Optional: include an estimate of human review cost (gate decisions x minutes x rate). */
  humanHourlyRateUsd: z.number().min(0).optional(),
  reviewMinutesPerGate: z.number().min(0).default(20),
  /** Releases that are unplanned fixes, for deployment rework rate. */
  reworkIssueTypes: z.array(z.string()).default(["Bug"]),
  reworkLabels: z.array(z.string()).default(["hotfix", "incident-fix"]),
  /**
   * Optional JQL finding production incidents caused by a released story; {key} is replaced with its key,
   * e.g. 'labels = incident AND issue in linkedIssues("{key}")'. Without it, change fail rate and
   * recovery time are reported as not measured.
   */
  incidentJql: z.string().optional(),
});
export type ReportingConfig = z.infer<typeof ReportingConfig>;

/** Where a lesson is folded in once approved, in order of preference: rules beat reminders. */
export const LessonTarget = z.enum(["config", "sensor", "claude-md", "skill", "memory-only"]);
export type LessonTarget = z.infer<typeof LessonTarget>;

/** Per-stage memory switches; unset values take the defaults in src/memory/retrieve.ts (STAGE_MEMORY_DEFAULTS). */
export const StageMemory = z.object({ pitfalls: z.boolean().optional(), lessons: z.boolean().optional(), search: z.boolean().optional() });
export type StageMemory = z.infer<typeof StageMemory>;

/**
 * Agent memory, owned by the harness. Episodes are facts derived from audit records; lessons are
 * proposed by a reflection job and reach agents only after a person approves them. Off by default.
 */
export const MemoryConfig = z.object({
  /** Master switch for showing memory to agents (pitfalls, lessons, the memory search tool). */
  enabled: z.boolean().default(false),
  /** Keep capturing episodes even while enabled is false, so turning memory on starts with history. */
  record: z.boolean().default(true),
  /** repo: memory belongs to one repository. project-group (sharing across repositories) is phase 3, not built yet. */
  scope: z.enum(["repo", "project-group"]).default("repo"),
  groups: z.record(z.string(), z.array(z.string())).default({}),
  episodes: z.object({
    retentionDays: z.number().int().min(1).max(3650).default(180),
    pushLimit: z.number().int().min(0).max(20).default(5),
    pushTokens: z.number().int().min(50).max(4000).default(600),
    halfLifeDays: z.number().min(1).max(365).default(30),
    detailMaxChars: z.number().int().min(40).max(1000).default(280),
  }).default({ retentionDays: 180, pushLimit: 5, pushTokens: 600, halfLifeDays: 30, detailMaxChars: 280 }),
  lessons: z.object({
    showLimit: z.number().int().min(0).max(20).default(8),
    showTokens: z.number().int().min(50).max(4000).default(400),
    expiryDays: z.number().int().min(1).max(730).default(90),
    /** People who may approve lessons. Empty: any named person except the requester of the only evidence run. */
    approvers: z.array(z.string()).default([]),
    /** Lessons whose evidence reached this risk tier need two different approvers. */
    twoApproversForTier: RiskTier.default("high"),
    /** Jira issue that collects lesson proposals for review, e.g. PROJ-123. Empty: proposals are only printed and kept as files. */
    lessonsIssue: z.string().default(""),
    targets: z.array(LessonTarget).min(1).default(["config", "sensor", "claude-md", "skill", "memory-only"]),
  }).default({ showLimit: 8, showTokens: 400, expiryDays: 90, approvers: [], twoApproversForTier: "high", lessonsIssue: "", targets: ["config", "sensor", "claude-md", "skill", "memory-only"] }),
  reflection: z.object({
    /** Cron schedule for running `agenticrig reflect` from CI or a scheduler; the harness has no scheduler of its own. */
    schedule: z.string().default("0 6 * * 1"),
    /** Reflect automatically after this many finished runs (0 = only when `agenticrig reflect` is run). */
    afterRuns: z.number().int().min(0).default(5),
    minOccurrences: z.number().int().min(2).default(3),
    minRuns: z.number().int().min(1).default(2),
    model: z.string().default("sonnet"),
    budgetUsd: z.number().positive().default(2),
  }).default({ schedule: "0 6 * * 1", afterRuns: 5, minOccurrences: 3, minRuns: 2, model: "sonnet", budgetUsd: 2 }),
  stages: z.record(z.string(), StageMemory).default({}),
}).superRefine((m, ctx) => {
  if (m.enabled && !m.record) ctx.addIssue({ code: "custom", path: ["record"], message: "memory.enabled is true but memory.record is false: there would be nothing to recall" });
  if (m.scope === "project-group") {
    ctx.addIssue({ code: "custom", path: ["scope"], message: Object.keys(m.groups).length
      ? "memory.scope project-group (sharing across repositories) is not built yet (AGNTRIG-126); use scope: repo"
      : "memory.scope project-group needs memory.groups, and is not built yet (AGNTRIG-126); use scope: repo" });
  }
});
export type MemoryConfig = z.infer<typeof MemoryConfig>;

export const Config = z.object({
  version: z.literal(1),
  project: z.object({
    name: z.string(),
    defaultBranch: z.string().default("main"),
    testCommand: z.string().default("npm test"),
    lintCommand: z.string().optional(),
    /** Operating principles prepended to every role prompt, delivery and planning. */
    promptPreamble: z.string().default("prompts/common.md"),
  }),
  jira: z.object({
    baseUrl: z.string().url(),
    projectKey: z.string().optional(),
    /** Optional transition names to move the issue as the run progresses. */
    transitions: z
      .object({ start: z.string().optional(), review: z.string().optional(), escalated: z.string().optional() })
      .default({}),
    postComments: z.boolean().default(true),
    /** Comment the validation results (checks after each stage) on the issue: when a stage passes, and when it fails. */
    validationComments: z.boolean().default(true),
    /**
     * Read people's comments on the issue into intake and discovery (and the epic's into planning).
     * Decisions are often recorded in comments after the description is written. Comments the harness
     * wrote ("[AgenticRig] ...") are left out; the rest are screened and fenced like the description.
     */
    readComments: z.boolean().default(true),
    /** The most recent human comments to include (oldest first in the prompt). */
    maxComments: z.number().int().min(1).max(100).default(20),
  }),
  github: z.object({
    owner: z.string(),
    repo: z.string(),
    branchPrefix: z.string().default("agenticrig/"),
    draftPullRequests: z.boolean().default(true),
    /** GitHub API base URL (override for GitHub Enterprise Server, e.g. https://github.corp.example/api/v3). */
    apiBaseUrl: z.string().url().optional(),
    /** GitHub web base URL (override for GitHub Enterprise Server, e.g. https://github.corp.example). */
    webBaseUrl: z.string().url().optional(),
  }),
  models: z.object({ default: z.string().default("sonnet") }).default({ default: "sonnet" }),
  budgets: z.object({
    runUsd: z.number().positive().default(10),
    maxAttemptsPerStage: z.number().int().min(1).max(10).default(3),
    /** Fractions of runUsd at which to warn: advisory, warning, critical. Breach = stop. */
    consumptionTiers: z.array(z.number().gt(0).lt(1)).length(3).default([0.6, 0.75, 0.9]),
  }),
  risk: z.object({ default: RiskTier.default("medium"), rules: z.array(RiskRule).default([]) }),
  /** Which gates apply at each risk tier. */
  gates: z.record(RiskTier, z.array(GateId)),
  /** Paths no agent may read or write (the harness, secrets, VCS internals). */
  protectedPaths: z.array(z.string()).default([]),
  guardrails: Guardrails.default(Guardrails.parse({})),
  sensors: z.record(z.string(), SensorDef),
  stages: z.array(StageDef).min(1),
  /** Plugin packs (Claude Code plugin folders) loaded into every agent session. */
  packs: z.array(z.string()).default([]),
  planning: PlanningConfig.default(PlanningConfig.parse({})),
  confluence: ConfluenceConfig.optional(),
  reporting: ReportingConfig.default(ReportingConfig.parse({})),
  memory: MemoryConfig.default(MemoryConfig.parse({})),
});
export type Config = z.infer<typeof Config>;

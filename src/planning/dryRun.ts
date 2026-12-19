import type { AgentRunner, StageRequest, StageResponse } from "../agents/runner.js";
import type { Requirement, RequirementsOutput, Story, StoriesOutput } from "./types.js";

/**
 * Offline stand-in for the planning agents, so `agenticrig plan --dry-run` shows the whole lane
 * without an API key. It makes two realistic mistakes on purpose, which the checks catch:
 * a vague NFR on the first requirements attempt, and an oversized story that leaves a
 * requirement uncovered on the first stories attempt.
 */

/** One plausible NFR per category, so every required category the prompt lists is covered. */
const NFR: Record<string, [string, string]> = {
  security: ["The service shall authenticate every request with OAuth 2.0 bearer tokens and enforce role-based access to preferences.", "OWASP ASVS 4.0 level 2 controls V2-V4 pass in the security review; 0 high findings in the pen test."],
  performance: ["The service shall return a person's notification preferences within 300 ms at the 95th percentile.", "p95 latency under 300 ms at 50 requests per second in the load test."],
  availability: ["The preferences API shall be available 99.9% of each calendar month.", "Monthly availability of 99.9% or more measured by the synthetic check."],
  observability: ["The service shall emit a structured log and a metric for every preference change and every suppressed notification.", "100% of changes and suppressions appear in logs and metrics within 60 seconds, with no personal data in log fields."],
  privacy: ["The service shall store only the contact channels a person opts into and delete them within 30 days of opt-out.", "Data review shows no unused contact fields; deletion job removes opted-out channels within 30 days."],
  compliance: ["The service shall record who changed a preference, when and from where, and keep that record for 6 years.", "Audit records retained 6 years (ISO 27001 / SOC 2 audit trail); sample of 20 changes fully traceable."],
  accessibility: ["The preferences screen shall meet WCAG 2.2 level AA.", "WCAG 2.2 AA audit passes with 0 failures."],
  interoperability: ["The service shall expose preferences via a versioned OpenAPI 3.1 contract.", "API responses pass OpenAPI 3.1 schema validation with 0 errors."],
};

function requirements(categories: string[], vague: boolean): RequirementsOutput {
  const fr: Requirement[] = [
    ["FR-1", "Preferences", "The service shall let a person choose, per notification type, which channels (email, SMS, in-app) are used.", "must"],
    ["FR-2", "Quiet hours", "The service shall hold non-urgent notifications during a person's quiet hours and send them when quiet hours end.", "must"],
    ["FR-3", "Defaults", "The service shall apply the organisation's default channels until a person saves their own choice.", "should"],
    ["FR-4", "Urgent override", "The service shall send notifications marked urgent immediately, ignoring quiet hours.", "must"],
  ].map(([id, category, statement, priority]) => ({ id, type: "functional", category, statement, rationale: "Stated in the epic.", acceptance: `A tester can confirm ${id} with a scripted scenario.`, priority: priority as Requirement["priority"], source: "epic description" }));
  const nfr: Requirement[] = categories.map((c, i) => {
    const [statement, acceptance] = NFR[c] ?? [`The service shall meet the organisation's ${c} standard.`, `${c} review passes with 0 open findings.`];
    return { id: `NFR-${i + 1}`, type: "non-functional", category: c, statement, rationale: `Required ${c} category.`, acceptance, priority: "must", source: "harness required category" };
  });
  if (vague) nfr[0] = { ...nfr[0], statement: nfr[0].statement.replace(/within .*$/, "fast."), acceptance: "Pages feel fast and user-friendly." };
  return { requirements: [...fr, ...nfr], assumptions: ["SMS and email providers already exist."], outOfScope: ["Marketing messages."], questions: ["Which notification types count as urgent?"], summary: `${fr.length} functional and ${nfr.length} non-functional requirements (dry run).` };
}

function stories(reqs: Requirement[], first: boolean): StoriesOutput {
  const nfrIds = reqs.filter((r) => r.type === "non-functional").map((r) => r.id);
  const ac = (id: string, given: string, when: string, then: string) => ({ id, given, when, then });
  const s: Story[] = [
    { id: "S1", title: "Choose notification channels per type", asA: "registered member", iWant: "to pick email, SMS or in-app for each notification type", soThat: "I get updates where I actually look", acceptanceCriteria: [ac("AC1", "a member with default channels", "they turn off email for reminders and save", "reminders are sent only by SMS and in-app"), ac("AC2", "a member with no verified phone number", "they select SMS", "the choice is rejected with the message 'Verify a phone number first'")], requirementIds: ["FR-1", "FR-3", ...nfrIds.slice(0, 2)], estimate: 5, priority: "must", dependsOn: [], labels: ["preferences"], notes: "" },
    { id: "S2", title: "Set quiet hours", asA: "registered member", iWant: "to set quiet hours", soThat: "non-urgent messages do not wake me", acceptanceCriteria: [ac("AC1", "quiet hours 22:00-07:00", "a non-urgent notification is due at 23:15", "it is sent at 07:00")], requirementIds: ["FR-2", ...nfrIds.slice(2)], estimate: first ? 13 : 5, priority: "must", dependsOn: ["S1"], labels: ["quiet-hours"], notes: first ? "Includes urgent override." : "" },
  ];
  if (!first) s.push({ id: "S3", title: "Send urgent notifications during quiet hours", asA: "care team member", iWant: "urgent notifications to bypass quiet hours", soThat: "time-critical messages reach people immediately", acceptanceCriteria: [ac("AC1", "a member in quiet hours", "an urgent notification is created", "it is sent within 60 seconds on every opted-in channel")], requirementIds: ["FR-4"], estimate: 3, priority: "must", dependsOn: ["S2"], labels: ["quiet-hours"], notes: "" });
  return { stories: s, summary: `${s.length} stories (dry run).` };
}

export class DryRunPlanRunner implements AgentRunner {
  private attempts = new Map<string, number>();
  /** Retries get only the feedback, so keep each stage's first task prompt. */
  private tasks = new Map<string, string>();

  async run(req: StageRequest): Promise<StageResponse> {
    const n = (this.attempts.get(req.stage.id) ?? 0) + 1;
    this.attempts.set(req.stage.id, n);
    const base = { ok: true, sessionId: `dry-plan-${req.stage.id}`, costUsd: 0.04, turns: 4, text: "", denials: [] };
    req.audit.write({ type: "dry-run.agent", runId: req.runId, stage: req.stage.id, attempt: n });
    if (!this.tasks.has(req.stage.id) || !req.resumeSessionId) this.tasks.set(req.stage.id, req.prompt);
    const task = this.tasks.get(req.stage.id)!;
    const title = task.match(/^Summary: (.*)$/m)?.[1] ?? "Planned epic";
    const categories = (task.match(/Required NFR categories: (.*)$/m)?.[1] ?? "security, performance").split(",").map((c) => c.trim());
    const reqs = (() => {
      const m = task.match(/## Approved requirements \(JSON\)\n(.*)$/m);
      return m ? (JSON.parse(m[1]) as Requirement[]) : [];
    })();
    switch (req.stage.id) {
      case "requirements":
        return { ...base, structured: requirements(categories, n === 1) };
      case "epic":
        return { ...base, structured: {
          title: title.replace(/^Dry-run epic: /, "").replace(/^./, (c) => c.toUpperCase()),
          problem: "Every notification goes by email, so people miss time-sensitive updates and turn notifications off altogether.",
          outcome: "People choose channels and quiet hours, and still receive urgent messages immediately.",
          personas: ["registered member", "care team member"],
          scopeIn: ["Channel choice per notification type", "Quiet hours", "Urgent override"],
          scopeOut: ["Marketing messages", "New channels such as push to wearables"],
          successMetrics: [{ metric: "Members who disable all notifications", baseline: "18%", target: "under 10% within 90 days of launch" }, { metric: "Missed time-sensitive notifications reported", baseline: "unknown", target: "50% fewer within 90 days" }],
          requirementIds: reqs.map((r) => r.id), risks: ["SMS costs rise if many members switch from email."], dependencies: ["SMS provider rate limits"], summary: "Epic enhanced (dry run).",
        } };
      case "stories":
        return { ...base, structured: stories(reqs, n === 1) };
      default:
        return { ...base, structured: { summary: "nothing to do" } };
    }
  }
}

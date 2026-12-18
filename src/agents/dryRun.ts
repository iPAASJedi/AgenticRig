import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { evaluateToolCall } from "../guards/policy.js";
import type { AgentRunner, StageRequest, StageResponse } from "./runner.js";

/**
 * Offline stand-in for the model. It writes plausible stage artifacts through the same
 * guard the real hooks use, so a dry run exercises the whole rig without an API key.
 * On the build stage's first attempt it deliberately writes outside the file plan, so
 * you can watch the guard deny it and the retry loop recover.
 */
export class DryRunRunner implements AgentRunner {
  private attempts = new Map<string, number>();

  constructor(private readonly issueKey: string) {}

  private write(req: StageRequest, rel: string, content: string, denials: StageResponse["denials"]): boolean {
    const decision = evaluateToolCall("Write", { file_path: rel, content }, req.policy);
    req.audit.write({ type: "tool.pre", runId: req.runId, stage: req.stage.id, tool: "Write", input: { file_path: rel, content_chars: content.length }, allowed: decision.allow, reason: decision.allow ? undefined : decision.reason, dryRun: true });
    if (!decision.allow) {
      denials.push({ tool: "Write", reason: decision.reason });
      return false;
    }
    const abs = join(req.cwd, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    return true;
  }

  /** Criterion ids currently in the spec, so generated tests and code follow spec changes. */
  private criteria(req: StageRequest): string {
    const p = join(req.cwd, `specs/${this.issueKey}.md`);
    return existsSync(p) ? (readFileSync(p, "utf8").match(/\bAC\d+\b/g) ?? []).join(", ") : "";
  }

  async run(req: StageRequest): Promise<StageResponse> {
    const k = this.issueKey;
    const n = (this.attempts.get(req.stage.id) ?? 0) + 1;
    this.attempts.set(req.stage.id, n);
    const denials: StageResponse["denials"] = [];
    const base = { ok: true, sessionId: `dry-${req.stage.id}`, costUsd: 0.05, turns: 3, text: "", denials };

    switch (req.stage.id) {
      case "intake":
        this.write(req, `specs/${k}.md`, `# ${k} spec\n\n## Acceptance criteria\n\n- AC1: Given a valid request, when it is processed, then a success result is returned.\n- AC2: Given an invalid request, when it is processed, then a validation error is returned.\n`, denials);
        return { ...base, structured: { riskTier: "medium", riskReason: "dry run", criteria: [{ id: "AC1", text: "Valid request returns success" }, { id: "AC2", text: "Invalid request returns a validation error" }], questions: [], summary: "Spec written (dry run)." } };
      case "discovery":
        this.write(req, `docs/agenticrig/${k}/discovery.md`, `# Discovery for ${k}\n\nNo legacy rules found (dry run).\n`, denials);
        return { ...base, structured: { summary: "Discovery notes written (dry run)." } };
      case "design": {
        const acs = this.criteria(req).split(", ").filter(Boolean);
        this.write(req, `docs/agenticrig/${k}/design.md`, [
          `# Design for ${k}`, "", "## Approach", "", "A single handler module validates the request and returns a result (dry run).", "",
          "## Acceptance criteria trace", "", "| AC | Design | Files | Test |", "| --- | --- | --- | --- |",
          ...acs.map((a) => `| ${a} | handler validates and responds | src/agenticrig-demo/handler.js | unit |`), "",
          "## File plan", "", "| Path | Change | Why | ACs |", "| --- | --- | --- | --- |", `| src/agenticrig-demo/** | create | new handler module | ${acs.join(", ")} |`, "",
        ].join("\n"), denials);
        return { ...base, structured: {
          filePlan: ["src/agenticrig-demo/**"],
          criteriaTrace: acs.map((a) => ({ criterion: a, approach: "The handler validates the request and returns a result.", files: ["src/agenticrig-demo/handler.js"] })),
          newDependencies: [], adrs: [], risks: [], openQuestions: [], summary: "Blueprint written (dry run).",
        } };
      }
      case "test":
        this.write(req, "test/agenticrig-demo/handler.test.js", `// Tests for ${this.criteria(req)} (dry run placeholder)\n`, denials);
        return { ...base, structured: { summary: "Failing tests written (dry run)." } };
      case "build":
        if (n === 1) {
          // Drift on purpose: an edit outside the agreed file plan. The guard must stop it.
          this.write(req, "package.json", "{}\n", denials);
          return { ...base, ok: true, structured: { summary: "Tried to edit package.json (dry run drift)." } };
        }
        this.write(req, "src/agenticrig-demo/handler.js", `// Implements ${this.criteria(req)} (dry run)\nexport const handle = (r) => (r && r.valid ? { ok: true } : { ok: false, error: "validation" });\n`, denials);
        return { ...base, structured: { summary: "Implemented within the file plan (dry run)." } };
      case "review":
        return { ...base, structured: { criteria: [
          { id: "AC1", criterion: "Valid request returns success", tests: ["test/agenticrig-demo/handler.test.js"], covered: true },
          { id: "AC2", criterion: "Invalid request returns a validation error", tests: ["test/agenticrig-demo/handler.test.js"], covered: true },
        ], summary: "All criteria covered (dry run)." } };
      case "release":
        this.write(req, `docs/agenticrig/${k}/release-notes.md`, `# Release notes for ${k}\n\nDry run.\n`, denials);
        return { ...base, structured: { summary: "Release notes drafted (dry run)." } };
      case "reflection": {
        // One memory-only lesson for the first candidate, citing all its evidence (dry run).
        const c = req.prompt.match(/- signature: (.+?) \| stage: (\S+) \|.*?\| evidence: ([\w,]+) \|/);
        if (!c) return { ...base, structured: { lessons: [], noLesson: [], summary: "No candidates (dry run)." } };
        return { ...base, structured: {
          lessons: [{ signature: c[1], statement: `At the ${c[2]} stage, look for the cause recorded as ${c[1]} before you return your output.`, stages: [c[2]], paths: [], target: "memory-only", suggestedChange: "", evidence: c[3].split(",") }],
          noLesson: [], summary: "One lesson drafted (dry run).",
        } };
      }
      default:
        return { ...base, structured: { summary: `Nothing to do for ${req.stage.id} (dry run).` } };
    }
  }
}

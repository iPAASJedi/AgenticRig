import type { PlanStageId } from "../config/schema.js";

/**
 * Structured outputs of the planning agents. The harness checks these, renders the documents
 * from them and publishes them to Jira; agents never write files or tickets themselves.
 */

export type Priority = "must" | "should" | "could" | "wont";

export interface Requirement {
  /** FR-1, FR-2, ... for functional; NFR-1, ... for non-functional. */
  id: string;
  type: "functional" | "non-functional";
  /** For NFRs: security, privacy, performance, availability, ... */
  category: string;
  /** One requirement, written with "shall" (EARS style where it fits). */
  statement: string;
  rationale: string;
  /** How a tester would know it is met: a fit criterion with a number or a named standard for NFRs. */
  acceptance: string;
  priority: Priority;
  /** Where it came from: the epic, a linked issue, the brief, the code. */
  source: string;
}

export interface RequirementsOutput {
  requirements: Requirement[];
  assumptions: string[];
  outOfScope: string[];
  questions: string[];
  summary: string;
}

export interface EpicOutput {
  title: string;
  problem: string;
  outcome: string;
  personas: string[];
  scopeIn: string[];
  scopeOut: string[];
  successMetrics: { metric: string; baseline: string; target: string }[];
  requirementIds: string[];
  risks: string[];
  dependencies: string[];
  summary: string;
}

export interface Criterion { id: string; given: string; when: string; then: string }

export interface Story {
  /** S1, S2, ... stable within the plan; Jira keys are added when published. */
  id: string;
  title: string;
  asA: string;
  iWant: string;
  soThat: string;
  acceptanceCriteria: Criterion[];
  requirementIds: string[];
  estimate: number;
  priority: Priority;
  dependsOn: string[];
  labels: string[];
  notes: string;
}

export interface StoriesOutput {
  stories: Story[];
  summary: string;
}

export type PlanOutputs = { requirements?: RequirementsOutput; epic?: EpicOutput; stories?: StoriesOutput };

const str = { type: "string" };
const strs = { type: "array", items: str };
const priority = { type: "string", enum: ["must", "should", "could", "wont"] };
const summary = { type: "string", description: "Two or three sentences on what you produced." };

export const PLAN_OUTPUT_SCHEMAS: Record<PlanStageId, Record<string, unknown>> = {
  requirements: {
    type: "object",
    required: ["requirements", "assumptions", "outOfScope", "questions", "summary"],
    properties: {
      requirements: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "type", "category", "statement", "rationale", "acceptance", "priority", "source"],
          properties: {
            id: { type: "string", description: "FR-n for functional, NFR-n for non-functional" },
            type: { type: "string", enum: ["functional", "non-functional"] },
            category: { type: "string", description: "functional area for FRs; for NFRs one of security, privacy, performance, availability, reliability, scalability, accessibility, usability, observability, compliance, interoperability, maintainability, data-retention" },
            statement: { type: "string", description: "One requirement using 'shall'" },
            rationale: str,
            acceptance: { type: "string", description: "Fit criterion. NFRs need a number with a unit or a named standard." },
            priority,
            source: str,
          },
        },
      },
      assumptions: strs,
      outOfScope: strs,
      questions: { type: "array", items: str, description: "Questions only a person can answer. Empty if none." },
      summary,
    },
  },
  epic: {
    type: "object",
    required: ["title", "problem", "outcome", "personas", "scopeIn", "scopeOut", "successMetrics", "requirementIds", "risks", "dependencies", "summary"],
    properties: {
      title: { type: "string", description: "Outcome-oriented epic title, at most 100 characters" },
      problem: str,
      outcome: str,
      personas: strs,
      scopeIn: strs,
      scopeOut: strs,
      successMetrics: {
        type: "array",
        items: { type: "object", required: ["metric", "baseline", "target"], properties: { metric: str, baseline: { type: "string", description: "Current value, or 'unknown'" }, target: { type: "string", description: "Number with unit and timeframe" } } },
      },
      requirementIds: strs,
      risks: strs,
      dependencies: strs,
      summary,
    },
  },
  stories: {
    type: "object",
    required: ["stories", "summary"],
    properties: {
      stories: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "title", "asA", "iWant", "soThat", "acceptanceCriteria", "requirementIds", "estimate", "priority", "dependsOn", "labels", "notes"],
          properties: {
            id: { type: "string", description: "S1, S2, ..." },
            title: str, asA: str, iWant: str, soThat: str,
            acceptanceCriteria: {
              type: "array",
              items: { type: "object", required: ["id", "given", "when", "then"], properties: { id: { type: "string", description: "AC1, AC2, ... within the story" }, given: str, when: str, then: str } },
            },
            requirementIds: strs,
            estimate: { type: "integer", description: "Story points from the configured scale" },
            priority,
            dependsOn: { type: "array", items: str, description: "Ids of stories that must be done first" },
            labels: strs,
            notes: str,
          },
        },
      },
      summary,
    },
  },
};

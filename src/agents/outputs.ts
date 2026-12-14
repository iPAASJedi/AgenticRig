import type { StageId } from "../config/schema.js";

/**
 * Structured output each stage must return (enforced through the SDK's json_schema
 * output format). The orchestrator acts on these fields, never on free text.
 */
const summary = { type: "string", description: "Two or three sentences on what was done." };

export const STAGE_OUTPUT_SCHEMAS: Partial<Record<StageId, Record<string, unknown>>> = {
  intake: {
    type: "object",
    required: ["riskTier", "riskReason", "criteria", "questions", "summary"],
    properties: {
      riskTier: { type: "string", enum: ["low", "medium", "high"] },
      riskReason: { type: "string" },
      criteria: {
        type: "array",
        items: { type: "object", required: ["id", "text"], properties: { id: { type: "string" }, text: { type: "string" } } },
      },
      questions: { type: "array", items: { type: "string" }, description: "Open questions for a human. Empty if none." },
      summary,
    },
  },
  design: {
    type: "object",
    required: ["filePlan", "criteriaTrace", "newDependencies", "adrs", "risks", "openQuestions", "summary"],
    properties: {
      filePlan: { type: "array", items: { type: "string" }, description: "Repo-relative paths or narrow globs the build stage may create, modify or delete. No test files, no protected paths." },
      criteriaTrace: {
        type: "array",
        description: "One entry per acceptance criterion id in the spec.",
        items: {
          type: "object", required: ["criterion", "approach", "files"],
          properties: { criterion: { type: "string", description: "AC id, e.g. AC1" }, approach: { type: "string" }, files: { type: "array", items: { type: "string" } } },
        },
      },
      newDependencies: {
        type: "array",
        items: { type: "object", required: ["name", "version", "reason"], properties: { name: { type: "string" }, version: { type: "string" }, reason: { type: "string" } } },
      },
      adrs: { type: "array", items: { type: "string" }, description: "Paths of ADRs written under docs/adr/." },
      risks: { type: "array", items: { type: "string" } },
      openQuestions: { type: "array", items: { type: "string" }, description: "Questions only a person can answer. Empty if none." },
      summary,
    },
  },
  review: {
    type: "object",
    required: ["criteria", "summary"],
    properties: {
      criteria: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "criterion", "tests", "covered"],
          properties: {
            id: { type: "string" }, criterion: { type: "string" },
            tests: { type: "array", items: { type: "string" } }, covered: { type: "boolean" },
          },
        },
      },
      summary,
    },
  },
};

export const DEFAULT_OUTPUT_SCHEMA = { type: "object", required: ["summary"], properties: { summary } };

export interface IntakeOutput {
  riskTier: "low" | "medium" | "high";
  riskReason: string;
  criteria: { id: string; text: string }[];
  questions: string[];
  summary: string;
}
export interface DesignOutput {
  filePlan: string[];
  criteriaTrace: { criterion: string; approach: string; files: string[] }[];
  newDependencies: { name: string; version: string; reason: string }[];
  adrs: string[];
  risks: string[];
  openQuestions: string[];
  summary: string;
}
export interface ReviewOutput { criteria: { id: string; criterion: string; tests: string[]; covered: boolean }[]; summary: string }

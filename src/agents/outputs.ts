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
    required: ["filePlan", "summary"],
    properties: {
      filePlan: { type: "array", items: { type: "string" }, description: "Repo-relative paths or globs the build stage may change." },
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
export interface DesignOutput { filePlan: string[]; summary: string }
export interface ReviewOutput { criteria: { id: string; criterion: string; tests: string[]; covered: boolean }[]; summary: string }

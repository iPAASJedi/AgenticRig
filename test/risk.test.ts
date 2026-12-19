import { test } from "node:test";
import assert from "node:assert/strict";
import { gatesFor, maxTier, ruleTier } from "../src/orchestrator/risk.js";
import { loadConfig } from "../src/config/load.js";
import { HARNESS_ROOT } from "./helpers.js";

const { config } = await loadConfig(`${HARNESS_ROOT}agenticrig.config.yaml`);
const item = (o: Partial<{ labels: string[]; summary: string; issueType: string }>) => ({
  key: "T-1", summary: o.summary ?? "Add endpoint", description: "", issueType: o.issueType ?? "Story", status: "", labels: o.labels ?? [], components: [], url: "",
});

test("default tier applies when no rule matches", () => assert.equal(ruleTier(item({}), config.risk).tier, "medium"));
test("labels raise the tier", () => assert.equal(ruleTier(item({ labels: ["Security"] }), config.risk).tier, "high"));
test("summary regex raises the tier", () => assert.equal(ruleTier(item({ summary: "Rotate encryption keys at startup" }), config.risk).tier, "high"));
test("a low rule sets low when nothing riskier matches", () => assert.equal(ruleTier(item({ labels: ["docs"] }), config.risk).tier, "low"));
test("highest matching rule wins", () => assert.equal(ruleTier(item({ labels: ["docs", "security"] }), config.risk).tier, "high"));
test("agent can raise, never lower", () => { assert.equal(maxTier("medium", "high"), "high"); assert.equal(maxTier("high", "low"), "high"); });
test("gates by tier", () => { assert.deepEqual(gatesFor("low", config.gates), []); assert.deepEqual(gatesFor("high", config.gates), ["spec", "design", "release"]); });

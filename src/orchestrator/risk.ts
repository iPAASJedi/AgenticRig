import type { Config, GateId, RiskTier } from "../config/schema.js";
import type { WorkItem } from "../integrations/jira/client.js";

const ORDER: RiskTier[] = ["low", "medium", "high"];
export const maxTier = (a: RiskTier, b: RiskTier): RiskTier => (ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b);

/**
 * Deterministic tier from config rules: the highest tier among matching rules, or the
 * default when none match. The intake agent may raise it, never lower it:
 * final tier = max(rule tier, agent tier).
 */
export function ruleTier(item: WorkItem, cfg: Config["risk"]): { tier: RiskTier; reasons: string[] } {
  const lower = (xs: string[]) => xs.map((x) => x.toLowerCase());
  const labels = lower(item.labels), comps = lower(item.components);
  const matched: RiskTier[] = [];
  const reasons: string[] = [];
  cfg.rules.forEach((r, i) => {
    const why =
      lower(r.whenLabels).find((l) => labels.includes(l)) ??
      lower(r.whenComponents).find((c) => comps.includes(c)) ??
      (lower(r.whenIssueTypes).includes(item.issueType.toLowerCase()) ? item.issueType : undefined) ??
      (r.whenSummaryMatches && new RegExp(r.whenSummaryMatches, "i").test(item.summary) ? `summary /${r.whenSummaryMatches}/` : undefined);
    if (why) { matched.push(r.tier); reasons.push(`rule ${i + 1} (${why}) -> ${r.tier}`); }
  });
  if (!matched.length) return { tier: cfg.default, reasons: [`no rule matched -> default ${cfg.default}`] };
  return { tier: matched.reduce(maxTier), reasons };
}

export function gatesFor(tier: RiskTier, gates: Config["gates"]): GateId[] {
  return gates[tier] ?? [];
}

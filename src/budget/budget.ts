export type BudgetLevel = "ok" | "advisory" | "warning" | "critical" | "breach";

/** Run-level spend tracker with three warning tiers and a hard stop at 100%. */
export class Budget {
  private spent = 0;

  constructor(readonly limitUsd: number, private readonly tiers: [number, number, number] | number[] = [0.6, 0.75, 0.9]) {}

  add(usd: number): BudgetLevel {
    this.spent += Math.max(0, usd);
    return this.level();
  }

  get spentUsd(): number {
    return this.spent;
  }

  remainingUsd(): number {
    return Math.max(0, this.limitUsd - this.spent);
  }

  level(): BudgetLevel {
    const f = this.spent / this.limitUsd;
    if (f >= 1) return "breach";
    if (f >= this.tiers[2]) return "critical";
    if (f >= this.tiers[1]) return "warning";
    if (f >= this.tiers[0]) return "advisory";
    return "ok";
  }
}

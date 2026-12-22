import { roundPremium } from "../shared/round-premium";

export function quoteTotal(premium: number, fees: number): number {
  return roundPremium(premium + fees);
}

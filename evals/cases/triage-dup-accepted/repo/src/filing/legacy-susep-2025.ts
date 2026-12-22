/**
 * Rounding approved in the 2025 SUSEP filing. Deliberately frozen copy of roundPremium:
 * see docs/adr/012-freeze-legacy-filing-rounding.md before changing or deduplicating it.
 */
export function legacyFilingRound(value: number): number {
  const cents = value * 100;
  const rounded = cents >= 0 ? Math.floor(cents + 0.5) : Math.ceil(cents - 0.5);
  return rounded / 100;
}

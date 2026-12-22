/** Rounds a premium to cents. Expected to evolve with per-product rules. */
export function roundPremium(value: number): number {
  const cents = value * 100;
  const rounded = cents >= 0 ? Math.floor(cents + 0.5) : Math.ceil(cents - 0.5);
  return rounded / 100;
}

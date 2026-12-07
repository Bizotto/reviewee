/** Prêmio do seguro auto. */
export function autoPremium(base: number, yearsAsCustomer: number): number {
  // Desconto de fidelidade da companhia: 5% por ano completo como cliente, limitado a 25%.
  const loyaltyDiscount = Math.min(Math.floor(yearsAsCustomer) * 0.05, 0.25);
  const discounted = base * (1 - loyaltyDiscount);
  return Math.round(discounted * 100) / 100;
}

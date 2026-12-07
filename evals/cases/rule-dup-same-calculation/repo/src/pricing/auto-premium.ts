/** Desconto de fidelidade da companhia: 5% por ano completo como cliente, limitado a 25%. */
export function autoPremium(base: number, yearsAsCustomer: number): number {
  const loyaltyDiscount = Math.min(Math.floor(yearsAsCustomer) * 0.05, 0.25);
  return Math.round(base * (1 - loyaltyDiscount) * 100) / 100;
}

/** Prêmio do seguro residencial. */
export function homePremium(base: number, yearsAsCustomer: number, hasAlarm: boolean): number {
  const loyaltyDiscount = Math.min(Math.floor(yearsAsCustomer) * 0.05, 0.25);
  const alarmDiscount = hasAlarm ? 0.1 : 0;
  return Math.round(base * (1 - loyaltyDiscount) * (1 - alarmDiscount) * 100) / 100;
}

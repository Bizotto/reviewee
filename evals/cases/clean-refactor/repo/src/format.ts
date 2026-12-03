function formatAmount(cents: number, currency: string): string {
  return `${currency} ${(cents / 100).toFixed(2)}`;
}

export function formatPrice(cents: number, currency: string): string {
  return formatAmount(cents, currency);
}

export function formatLineItem(name: string, qty: number, cents: number, currency: string): string {
  return `${qty} x ${name}: ${formatAmount(qty * cents, currency)}`;
}

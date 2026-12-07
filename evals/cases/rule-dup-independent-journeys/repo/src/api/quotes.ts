export async function createQuote(values: Record<string, string>): Promise<void> {
  await fetch("/api/quotes", { method: "POST", body: JSON.stringify(values) });
}

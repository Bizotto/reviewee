export async function createQuote(values: Record<string, string>): Promise<void> {
  await fetch("/api/quotes", { method: "POST", body: JSON.stringify(values) });
}

export async function updateQuote(id: string, values: Record<string, string>): Promise<void> {
  await fetch(`/api/quotes/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(values) });
}

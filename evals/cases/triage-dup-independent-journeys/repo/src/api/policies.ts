/**
 * Migrates a policy from another insurer. Unlike a quote, it carries over the previous
 * policy number and bonus class and is priced by the migration engine.
 */
export async function migratePolicy(previousInsurer: string, policyNumber: string): Promise<void> {
  await fetch("/api/migrations", { method: "POST", body: JSON.stringify({ previousInsurer, policyNumber }) });
}

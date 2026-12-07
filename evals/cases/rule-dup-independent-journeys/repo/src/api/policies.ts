export interface MigrationRequest {
  previousInsurer: string;
  policyNumber: string;
  bonusClass: string;
}

/**
 * Migrates a policy from another insurer. Unlike a new quote, it carries over the
 * previous policy number and bonus class, and is priced by the migration engine.
 */
export async function migratePolicy(request: MigrationRequest): Promise<void> {
  await fetch("/api/migrations", { method: "POST", body: JSON.stringify(request) });
}

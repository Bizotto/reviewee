import { migratePolicy } from "../api/policies";
import { type StepForm, validateStep } from "../forms/validate-step";

/** Advances the migration journey: validates the step, migrates the policy, moves on. */
export async function handleNextMigration(form: StepForm, step: number): Promise<number> {
  const isValid = await validateStep(form);
  if (!isValid) return step;
  await migratePolicy({
    previousInsurer: form.values.previousInsurer ?? "",
    policyNumber: form.values.policyNumber ?? "",
    bonusClass: form.values.bonusClass ?? "",
  });
  return step + 1;
}

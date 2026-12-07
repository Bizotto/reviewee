import { migratePolicy } from "../api/policies";
import { type StepForm, validateStep } from "../forms/validate-step";

/** Migration journey: validate the step, migrate the policy, move on. */
export async function handleNextMigration(form: StepForm, step: number): Promise<number> {
  const isValid = await validateStep(form);
  if (!isValid) return step;
  await migratePolicy(form.values.previousInsurer ?? "", form.values.policyNumber ?? "");
  return step + 1;
}

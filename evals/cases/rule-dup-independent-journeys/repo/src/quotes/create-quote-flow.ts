import { createQuote } from "../api/quotes";
import { type StepForm, validateStep } from "../forms/validate-step";

/** Advances the new-quote journey: validates the step, saves the quote, moves on. */
export async function handleNextCreate(form: StepForm, step: number): Promise<number> {
  const isValid = await validateStep(form);
  if (!isValid) return step;
  await createQuote(form.values);
  return step + 1;
}

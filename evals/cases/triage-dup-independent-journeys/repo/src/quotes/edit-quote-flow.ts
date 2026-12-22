import { updateQuote } from "../api/quotes";
import { type StepForm, validateStep } from "../forms/validate-step";

/** Edit journey: validate the step, update the quote, move on. */
export async function handleNextEdit(form: StepForm, step: number): Promise<number> {
  const isValid = await validateStep(form);
  if (!isValid) return step;
  await updateQuote(form.values.quoteId ?? "", form.values);
  return step + 1;
}

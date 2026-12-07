export interface StepForm {
  values: Record<string, string>;
  requiredFields: string[];
}

/** Checks that every required field of the current step is filled. */
export async function validateStep(form: StepForm): Promise<boolean> {
  return form.requiredFields.every((field) => (form.values[field] ?? "").trim() !== "");
}

import { z } from "zod";

/** Home quote: Brazilian ZIP code, dwelling type, and the minimum insurable value. */
export const homeQuoteSchema = z.object({
  zipCode: z.string().regex(/^[0-9]{8}$/),
  dwelling: z.enum(["house", "apartment"]),
  insuredValue: z.number().min(50000),
});

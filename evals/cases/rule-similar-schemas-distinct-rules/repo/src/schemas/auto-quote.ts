import { z } from "zod";

/** Auto quote: Mercosul plate, usage type, and a main driver of legal driving age. */
export const autoQuoteSchema = z.object({
  plate: z.string().regex(/^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/),
  usage: z.enum(["personal", "commercial"]),
  mainDriverAge: z.number().int().min(18),
});

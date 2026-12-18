import { z } from "zod";
export const label = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !value.includes(String.fromCharCode(0)));

export const owner = z.strictObject({ type: label, id: label, field: label });

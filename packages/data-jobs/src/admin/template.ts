import { z } from "zod";

const empty = (schema: z.core.JSONSchema.JSONSchema): unknown => {
  if ("default" in schema) return schema.default;
  if (schema.anyOf?.some((option) => option.type === "null")) return null;

  switch (schema.type) {
    case "object":
      return Object.fromEntries(
        Object.entries(schema.properties ?? {}).map(([key, value]) => [
          key,
          typeof value === "boolean" ? null : empty(value),
        ]),
      );
    case "array":
      return [];
    case "string":
      return "";
    case "integer":
    case "number":
      return 0;
    case "boolean":
      return false;
    default:
      return null;
  }
};

export const template = (schema: z.ZodType) =>
  JSON.stringify(
    empty(z.toJSONSchema(schema, { io: "input", reused: "inline" })),
    null,
    2,
  );

/**
 * zod -> JSON Schema for LLM tool input schemas, using zod 4's built-in converter.
 * Input shape: fields with .optional()/.default() are not required (the model may omit them; parsing fills defaults).
 * Every object is closed (additionalProperties: false). Anything not representable becomes {} (any).
 * The top-level "$schema" key is dropped (tool APIs reject it).
 */
import { z } from "zod";

export type JsonSchema = Record<string, unknown>;

function close(s: unknown): void {
  if (Array.isArray(s)) { s.forEach(close); return; }
  if (!s || typeof s !== "object") return;
  const o = s as JsonSchema;
  if (o.type === "object" && o.properties && o.additionalProperties === undefined) o.additionalProperties = false;
  for (const v of Object.values(o)) close(v);
}

export function zodToJsonSchema(schema: z.ZodType): JsonSchema {
  const out = z.toJSONSchema(schema, { io: "input", unrepresentable: "any", target: "draft-2020-12" }) as JsonSchema;
  delete out.$schema;
  close(out);
  return out;
}

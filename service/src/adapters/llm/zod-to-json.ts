/**
 * Minimal zod 3 -> JSON Schema converter for the types used in service/src/schemas.
 * Supports: object, string (min/max/email/url/datetime), number (int/min/max), boolean, enum,
 * native enum, literal, array (min/max), optional, nullable, default, union, record, effects
 * (refine/preprocess/transform -> inner schema). Unknown types fall back to {} (any).
 */
import type { ZodTypeAny } from "zod";

export type JsonSchema = Record<string, unknown>;

interface Check { kind: string; value?: number; inclusive?: boolean }

function def(s: ZodTypeAny): Record<string, unknown> & { typeName: string } {
  return (s as unknown as { _def: Record<string, unknown> & { typeName: string } })._def;
}

/** True when the property may be omitted from its parent object. */
function isOptional(s: ZodTypeAny): boolean {
  const t = def(s).typeName;
  if (t === "ZodOptional" || t === "ZodDefault") return true;
  if (t === "ZodEffects") return isOptional(def(s).schema as ZodTypeAny);
  return false;
}

export function zodToJsonSchema(schema: ZodTypeAny): JsonSchema {
  const d = def(schema);
  const out = convert(schema);
  if (typeof d.description === "string" && out.description === undefined) out.description = d.description;
  return out;
}

function convert(schema: ZodTypeAny): JsonSchema {
  const d = def(schema);
  switch (d.typeName) {
    case "ZodObject": {
      const shape = (typeof d.shape === "function" ? (d.shape as () => Record<string, ZodTypeAny>)() : d.shape) as Record<string, ZodTypeAny>;
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      for (const [k, v] of Object.entries(shape)) {
        properties[k] = zodToJsonSchema(v);
        if (!isOptional(v)) required.push(k);
      }
      const o: JsonSchema = { type: "object", properties, additionalProperties: false };
      if (required.length) o.required = required;
      return o;
    }
    case "ZodString": {
      const o: JsonSchema = { type: "string" };
      for (const c of (d.checks as Check[]) ?? []) {
        if (c.kind === "min") o.minLength = c.value;
        else if (c.kind === "max") o.maxLength = c.value;
        else if (c.kind === "length") { o.minLength = c.value; o.maxLength = c.value; }
        else if (c.kind === "email") o.format = "email";
        else if (c.kind === "url") o.format = "uri";
        else if (c.kind === "datetime") o.format = "date-time";
      }
      return o;
    }
    case "ZodNumber": {
      const o: JsonSchema = { type: "number" };
      for (const c of (d.checks as Check[]) ?? []) {
        if (c.kind === "int") o.type = "integer";
        else if (c.kind === "min") o[c.inclusive === false ? "exclusiveMinimum" : "minimum"] = c.value;
        else if (c.kind === "max") o[c.inclusive === false ? "exclusiveMaximum" : "maximum"] = c.value;
      }
      return o;
    }
    case "ZodBoolean": return { type: "boolean" };
    case "ZodNull": return { type: "null" };
    case "ZodEnum": return { type: "string", enum: [...(d.values as string[])] };
    case "ZodNativeEnum": return { enum: Object.values(d.values as Record<string, string | number>) };
    case "ZodLiteral": {
      const v = d.value as unknown;
      const t = v === null ? "null" : typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : "string";
      return { type: t, const: v };
    }
    case "ZodArray": {
      const o: JsonSchema = { type: "array", items: zodToJsonSchema(d.type as ZodTypeAny) };
      const min = d.minLength as { value: number } | null;
      const max = d.maxLength as { value: number } | null;
      const exact = d.exactLength as { value: number } | null;
      if (min) o.minItems = min.value;
      if (max) o.maxItems = max.value;
      if (exact) { o.minItems = exact.value; o.maxItems = exact.value; }
      return o;
    }
    case "ZodOptional": return zodToJsonSchema(d.innerType as ZodTypeAny);
    case "ZodNullable": return { anyOf: [zodToJsonSchema(d.innerType as ZodTypeAny), { type: "null" }] };
    case "ZodDefault": {
      const inner = zodToJsonSchema(d.innerType as ZodTypeAny);
      try { inner.default = (d.defaultValue as () => unknown)(); } catch { /* ignore */ }
      return inner;
    }
    case "ZodUnion": case "ZodDiscriminatedUnion": {
      const opts = (Array.isArray(d.options) ? d.options : [...(d.options as Map<unknown, ZodTypeAny>).values()]) as ZodTypeAny[];
      return { anyOf: opts.map((o) => zodToJsonSchema(o)) };
    }
    case "ZodRecord": return { type: "object", additionalProperties: zodToJsonSchema(d.valueType as ZodTypeAny) };
    case "ZodEffects": return zodToJsonSchema(d.schema as ZodTypeAny);
    case "ZodBranded": return zodToJsonSchema(d.type as ZodTypeAny);
    case "ZodLazy": return zodToJsonSchema((d.getter as () => ZodTypeAny)());
    default: return {};
  }
}

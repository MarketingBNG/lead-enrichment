/**
 * Strict tool input (Anthropic structured outputs, `strict: true` on the tool): the API then guarantees the input
 * matches the schema, so an answer can no longer come back nested in another section, as JSON text, or with sections
 * left out. Docs: https://platform.claude.com/docs/en/agents-and-tools/tool-use/strict-tool-use
 *
 * Strict mode allows few optional fields (24 per request) and few fields that can be null (16), no length or count
 * limits, and a bounded grammar size (the full research form is too large: it is filled in parts, see splitSchema).
 * So the form sent to the API ("wire schema") has every field required, no null (a blank is "" for text, 0 for numbers)
 * and no limits. fromStrictInput() turns those blanks back into null wherever the real schema allows null; zod then
 * checks the limits on our side (too long is cut, as before).
 */
import type { JsonSchema } from "./zod-to-json.js";

/** Keywords strict mode does not take (checked by zod after the answer arrives). */
const DROP = new Set(["minLength", "maxLength", "maxItems", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "pattern", "default"]);

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The schema without its null option, and whether it had one. */
function nonNull(s: JsonSchema): { base: JsonSchema; nullable: boolean } {
  if (Array.isArray(s.anyOf)) {
    const all = s.anyOf as JsonSchema[];
    const rest = all.filter((x) => x?.type !== "null");
    if (rest.length === 1 && rest.length < all.length) {
      const { anyOf: _, ...own } = s;
      return { base: { ...rest[0], ...own }, nullable: true };
    }
  }
  if (Array.isArray(s.type) && s.type.includes("null")) {
    const t = (s.type as string[]).filter((x) => x !== "null");
    if (t.length === 1) return { base: { ...s, type: t[0] }, nullable: true };
  }
  return { base: s, nullable: false };
}

const hasUnknown = (s: JsonSchema) => Array.isArray(s.enum) && s.enum.includes("unknown");

/** What a blank looks like for a field that can be null: undefined when the field has no blank (kept as is). */
function blankOf(s: JsonSchema): "" | 0 | undefined {
  if (Array.isArray(s.enum)) return hasUnknown(s) ? undefined : "";
  if (s.type === "string") return "";
  if (s.type === "number" || s.type === "integer") return 0;
  return undefined;
}

function note(s: JsonSchema, text: string): JsonSchema {
  const d = typeof s.description === "string" && s.description ? `${s.description} ` : "";
  return { ...s, description: `${d}${text}` };
}

/** The wire schema for a strict tool: every field required, no null, no limits. */
export function toStrictSchema(s: JsonSchema): JsonSchema {
  const { base, nullable } = nonNull(s);
  let out: JsonSchema = {};
  for (const [k, v] of Object.entries(base)) {
    if (DROP.has(k)) continue;
    if (k === "minItems" && typeof v === "number" && v > 1) continue;
    out[k] = v;
  }
  if (out.type === "object" && isObj(out.properties)) {
    const props = out.properties as Record<string, JsonSchema>;
    out.properties = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, toStrictSchema(v)]));
    out.required = Object.keys(props);
    out.additionalProperties = false;
  }
  if (isObj(out.items)) out.items = toStrictSchema(out.items as JsonSchema);
  if (nullable) {
    const blank = blankOf(base);
    if (blank === "" && Array.isArray(out.enum)) out.enum = [...(out.enum as unknown[]), ""];
    if (blank === "") out = note(out, 'Use "" when unknown.');
    else if (blank === 0) out = note(out, "Use 0 when unknown.");
    else if (out.type === "array") out = note(out, "Use [] when none.");
  }
  return out;
}

/** A strict answer in the real schema's terms: blanks ("" / 0) become null where the real schema allows null. */
export function fromStrictInput(v: unknown, s: JsonSchema): unknown {
  const { base, nullable } = nonNull(s);
  if (nullable) {
    const blank = blankOf(base);
    if (blank !== undefined && (blank === "" ? typeof v === "string" && v.trim() === "" : v === 0)) return null;
  }
  if (base.type === "object" && isObj(base.properties) && isObj(v)) {
    const props = base.properties as Record<string, JsonSchema>;
    // fromEntries: a "__proto__" key stays a plain key
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, Object.hasOwn(props, k) ? fromStrictInput(x, props[k]!) : x]));
  }
  if (base.type === "array" && isObj(base.items) && Array.isArray(v)) return v.map((x) => fromStrictInput(x, base.items as JsonSchema));
  return v;
}

/** An object schema cut down to some of its top-level fields. */
export function pickSchema(s: JsonSchema, keys: string[]): JsonSchema {
  const props = (s.properties ?? {}) as Record<string, JsonSchema>;
  const kept = keys.filter((k) => Object.hasOwn(props, k));
  return { ...s, properties: Object.fromEntries(kept.map((k) => [k, props[k]!])), required: kept };
}

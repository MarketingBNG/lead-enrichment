/** Generic config-rule evaluator used by ICP scoring and routing (pure). */
export type RuleOp = "exists" | "eq" | "neq" | "in" | "nin" | "gte" | "lte" | "contains_any" | "matches";
export interface Rule { field: string; op: RuleOp; value?: unknown }

export function getPath(obj: unknown, dotted: string): unknown {
  let cur: unknown = obj;
  for (const part of dotted.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** undefined, null, blank string or empty array. */
export function isMissingValue(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);
}

const lc = (v: unknown): unknown => (typeof v === "string" ? v.toLowerCase() : v);
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);

/** A missing field is false for every op except neq and nin. */
export function evalRule(rule: Rule, obj: unknown): boolean {
  const v = getPath(obj, rule.field);
  if (isMissingValue(v)) return rule.op === "neq" || rule.op === "nin";
  switch (rule.op) {
    case "exists": return true;
    case "eq": return v === rule.value;
    case "neq": return v !== rule.value;
    case "in": return asArray(rule.value).includes(v);
    case "nin": return !asArray(rule.value).includes(v);
    case "gte": return typeof v === "number" && typeof rule.value === "number" && v >= rule.value;
    case "lte": return typeof v === "number" && typeof rule.value === "number" && v <= rule.value;
    case "contains_any": {
      const want = new Set(asArray(rule.value).map(lc));
      return asArray(v).some((x) => want.has(lc(x)));
    }
    case "matches": {
      if (typeof rule.value !== "string") return false;
      try { return new RegExp(rule.value, "i").test(String(v)); } catch { return false; }
    }
    default: return false;
  }
}

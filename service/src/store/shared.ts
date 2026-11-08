/** Semantics shared by the memory and Postgres stores so both behave identically. */
export const DEFAULT_LIMIT = 100;
/** Normalizes any ISO-8601 string to the canonical UTC form returned by both stores. */
export function iso(v: string | Date): string {
  const d = typeof v === "string" ? new Date(v) : v;
  if (Number.isNaN(d.getTime())) throw new Error(`invalid timestamp: ${String(v)}`);
  return d.toISOString();
}
export const ID_PREFIX = { deadLetter: "dl", audit: "aud", review: "rev", send: "send", research: "res" } as const;

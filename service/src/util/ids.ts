import { randomUUID } from "node:crypto";
import type { IdGen } from "../ports/index.js";

export function randomIds(): IdGen {
  return { next: (prefix: string) => `${prefix}_${randomUUID()}` };
}

/** Deterministic ids for tests: `${prefix}_1`, `${prefix}_2`, ... (counter per prefix). */
export function sequentialIds(): IdGen {
  const counters = new Map<string, number>();
  return {
    next(prefix: string) {
      const n = (counters.get(prefix) ?? 0) + 1;
      counters.set(prefix, n);
      return `${prefix}_${n}`;
    },
  };
}

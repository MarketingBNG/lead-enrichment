import type { Clock } from "../ports/index.js";

export const systemClock: Clock = { now: () => new Date() };

export interface FixedClock extends Clock {
  advance(ms: number): void;
  set(iso: string): void;
}

export function fixedClock(iso: string): FixedClock {
  let t = Date.parse(iso);
  if (Number.isNaN(t)) throw new Error(`fixedClock: invalid ISO ${iso}`);
  return {
    now: () => new Date(t),
    advance(ms: number) { t += ms; },
    set(next: string) {
      const v = Date.parse(next);
      if (Number.isNaN(v)) throw new Error(`fixedClock: invalid ISO ${next}`);
      t = v;
    },
  };
}

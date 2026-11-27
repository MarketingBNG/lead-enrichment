/**
 * Counts research answers the AI cut short (stop_reason max_tokens), per day, so the Ops page can show how often it happens.
 * Stored in the kv store (one small counter per day); the Ops summary adds up the last 7 days.
 */
import type { Deps } from "../deps.js";

export const RESEARCH_MAX_TOKENS = 16000;
export const SHORTER_ANSWER_NOTE = "\n\nYour previous answer was cut off because it was too long. Answer again, much shorter: keep every text field brief, list only the most important items, and make sure you finish by calling the tool with the complete result.";
const KEY = (day: string) => `research:max_tokens:${day}`;
const day = (d: Date) => d.toISOString().slice(0, 10);

export async function recordTruncation(deps: Pick<Deps, "stores" | "clock">, n = 1): Promise<void> {
  const k = KEY(day(deps.clock.now()));
  const cur = Number(await deps.stores.kv.get(k)) || 0;
  await deps.stores.kv.set(k, String(cur + n));
}

/** Cut-short answers in the last `days` days (including today). */
export async function truncationCount(deps: Pick<Deps, "stores" | "clock">, days = 7): Promise<number> {
  const now = deps.clock.now().getTime();
  let total = 0;
  for (let i = 0; i < days; i++) total += Number(await deps.stores.kv.get(KEY(day(new Date(now - i * 86_400_000))))) || 0;
  return total;
}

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

/** Warn (Admin health line) from this share of the week's AI research answers, and never below CUT_SHORT_MIN cut-short answers. */
export const CUT_SHORT_WARN_SHARE = 0.01;
export const CUT_SHORT_MIN = 5;

/** AI research answers finished in the last `days` days (passed, held or failed; form-only verdicts made no AI call). */
export async function researchAnswerCount(deps: Pick<Deps, "stores" | "clock">, days = 7): Promise<number> {
  const now = deps.clock.now();
  const o = await deps.stores.research.overview(new Date(now.getTime() - days * 86_400_000).toISOString(), new Date(now.getTime() + 60_000).toISOString(), 0); // end just after now (the range end is exclusive)
  return Math.max(0, o.passed + o.held + o.failed - o.passedFormOnly - o.heldFormOnly);
}

/** Too many cut-short answers: at least CUT_SHORT_MIN and over CUT_SHORT_WARN_SHARE of the answers (answers unknown: the count alone). */
export function cutShortTooMany(cutShort: number, answers: number): boolean {
  if (cutShort < CUT_SHORT_MIN) return false;
  return answers <= 0 || cutShort / answers > CUT_SHORT_WARN_SHARE;
}

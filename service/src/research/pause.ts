/**
 * Pause switch for paid AI research. Kept in the database, so it needs no deploy and survives restarts; the route that flips it
 * writes the activity log. While it is on, no NEW paid research starts: new, backfill and on-demand research, batch submits,
 * the weekly audit and paid fact checks all wait. Research already sent to the AI finishes. Free steps keep working
 * (decisions from the form alone, re-applying the rules to stored research, imports).
 */
import type { Deps } from "../deps.js";

export const PAUSE_KEY = "research:pause";
export interface ResearchPause { paused: boolean; by?: string; byName?: string; at?: string; reason?: string }

/** Read at most this often per process (evaluateLead asks once per lead, and backfill walks hundreds). Two instances agree within this time. */
const CACHE_MS = 5_000;
const cache = new WeakMap<object, { at: number; value: ResearchPause }>();

type PauseDeps = Pick<Deps, "stores" | "clock">;

export async function getResearchPause(deps: PauseDeps, opts: { fresh?: boolean } = {}): Promise<ResearchPause> {
  const kv = deps.stores.kv;
  const now = deps.clock.now().getTime();
  const hit = cache.get(kv);
  if (!opts.fresh && hit && now >= hit.at && now - hit.at < CACHE_MS) return hit.value;
  const raw = await kv.get(PAUSE_KEY);
  let value: ResearchPause = { paused: false };
  if (raw) {
    try {
      const v: unknown = JSON.parse(raw);
      if (v && typeof v === "object" && (v as ResearchPause).paused === true) value = v as ResearchPause;
    } catch {
      // A switch that was set but cannot be read stays ON: stopping spend is the safe side. Resume clears it.
      value = { paused: true, reason: "The pause setting could not be read; resume research to clear it." };
    }
  }
  cache.set(kv, { at: now, value });
  return value;
}

export const researchPaused = async (deps: PauseDeps): Promise<boolean> => (await getResearchPause(deps)).paused;

export async function setResearchPause(deps: PauseDeps, paused: boolean, actor: { id: string; name?: string }, reason?: string): Promise<ResearchPause> {
  const why = reason?.trim().slice(0, 200);
  const value: ResearchPause = paused
    ? { paused: true, by: actor.id, ...(actor.name ? { byName: actor.name } : {}), at: deps.clock.now().toISOString(), ...(why ? { reason: why } : {}) }
    : { paused: false };
  await deps.stores.kv.set(PAUSE_KEY, paused ? JSON.stringify(value) : "");
  cache.delete(deps.stores.kv);
  return value;
}

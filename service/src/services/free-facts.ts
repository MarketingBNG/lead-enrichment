/**
 * Facts from Apollo's and Clay's FREE searches (no credits, no AI), loaded from outside for leads the app has not researched:
 * the person's current title, their employer, how many senior people Apollo lists there, and Clay's company record.
 * Kept as one kv document (a few thousand small entries) so lists of thousands of leads read it once; Zoho is never written.
 * They only fill BLANK lead fields in memory: a title / company typed in Zoho always wins.
 */
import type { Deps } from "../deps.js";

export interface FreeFacts {
  title?: string; org?: string; seniorPeople?: number;
  /** Where the title came from (absent = Apollo, the first source loaded this way). */
  titleSource?: "apollo" | "clay";
  clay?: { name: string; size?: string | null; country?: string | null; industry?: string | null; linkedin?: string | null };
  at: string;
}
const KEY = "facts:free:v1";
const TTL_MS = 5 * 60_000;
const cache = new WeakMap<object, { at: number; map: Record<string, FreeFacts> }>();

export async function loadFreeFacts(deps: Pick<Deps, "stores">): Promise<Record<string, FreeFacts>> {
  const hit = cache.get(deps.stores);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.map;
  let map: Record<string, FreeFacts> = {};
  try { const raw = await deps.stores.kv.get(KEY); if (raw) map = JSON.parse(raw) as Record<string, FreeFacts>; } catch { map = hit?.map ?? {}; }
  cache.set(deps.stores, { at: Date.now(), map });
  return map;
}

export async function saveFreeFacts(deps: Pick<Deps, "stores">, items: Array<{ id: string } & Omit<FreeFacts, "at">>, nowIso: string): Promise<number> {
  cache.delete(deps.stores);
  const map = { ...(await loadFreeFacts(deps)) };
  for (const { id, ...f } of items) map[id] = { ...map[id], ...f, at: nowIso };
  await deps.stores.kv.set(KEY, JSON.stringify(map));
  cache.set(deps.stores, { at: Date.now(), map });
  return items.length;
}

const JUNK_COMPANY = /^(na|n\/a|none|nil|null|no|test|company|self|individual|personal|-|\.)*$/i;
/** The lead with its blank title / company filled from the free facts (in memory only). */
export function withFreeFacts<T extends { title?: string | null; company?: string | null }>(lead: T, f: FreeFacts | undefined): T {
  if (!f) return lead;
  const title = !lead.title?.trim() && f.title ? f.title : undefined;
  const company = JUNK_COMPANY.test(lead.company?.trim() ?? "") ? (f.org ?? f.clay?.name) : undefined;
  return title || company ? { ...lead, ...(title ? { title } : {}), ...(company ? { company } : {}) } : lead;
}
/** One line for the tier tooltip: where the extra facts came from. */
export function freeFactsNote(f: FreeFacts | undefined): string {
  if (!f) return "";
  const src = f.titleSource === "clay" ? "Clay" : "Apollo";
  const parts = [f.title ? `${src} title: ${f.title}${f.org ? ` at ${f.org}` : ""}` : f.org ? `${src} company: ${f.org}` : "",
    f.seniorPeople ? `${f.seniorPeople} senior ${f.seniorPeople === 1 ? "person" : "people"} listed in Apollo` : "", f.clay ? `Clay: ${f.clay.name}${f.clay.size ? ` (${f.clay.size})` : ""}` : ""].filter(Boolean);
  return parts.join(" · ");
}

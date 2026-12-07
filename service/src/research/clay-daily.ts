/**
 * Daily Clay step (7 Dec 2026): held leads never looked up in Clay (newest research first) get the Clay lookup (research/clay.ts),
 * up to CLAY_DAILY_LEADS a day and while the plan's result quota lasts. Only the leads where Clay found something are decided
 * again, through the re-check by id with the fact check on (a lead that now passes is fact-checked before it is released).
 * Leads Clay knows nothing about are not re-checked, and the re-check runs without the People Data Labs step (noPdl), so this
 * step never spends PDL's monthly matches or the paid job check; pdlDaily does that on its own schedule. Once a day.
 */
import type { Deps } from "../deps.js";
import { triage } from "../core/gate.js";
import { applyClayFacts, clayRoom, clayWorthAsking } from "./clay.js";
import { regateHeld } from "./regate.js";

export async function clayDaily(deps: Deps): Promise<{ picked: number; found: number; nowPass: number }> {
  const none = { picked: 0, found: 0, nowPass: 0 };
  if (!deps.claySearch || (deps.env.CLAY_DAILY_LEADS ?? 200) <= 0) return none;
  const guard = `clay:daily:${deps.clock.now().toISOString().slice(0, 10)}`;
  if (await deps.stores.kv.get(guard)) return none;
  await deps.stores.kv.set(guard, "1");
  const since = new Date(deps.clock.now().getTime() - 365 * 86_400_000).toISOString();
  const latest = new Map<string, Awaited<ReturnType<typeof deps.stores.research.sampleDone>>[number]>();
  for (const r of await deps.stores.research.sampleDone(since, 20_000)) {
    const cur = latest.get(r.zohoLeadId);
    if (!cur || r.requestedAt > cur.requestedAt) latest.set(r.zohoLeadId, r);
  }
  const todo = [...latest.values()]
    .filter((r) => r.gate?.outcome === "hold" && !r.gate.review && !!r.data && !r.data.clayCheckedAt && !r.data.clayPoc && clayWorthAsking(r.gate.reasons))
    .sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1));
  const found: string[] = [];
  let picked = 0, failures = 0;
  for (const rec of todo) {
    if (!(await clayRoom(deps)) || failures >= 3) break;
    // Newer research on this lead (requested/failed) wins over this record.
    const hist = await deps.stores.research.forLead(rec.zohoLeadId, 1);
    if (hist[0] && hist[0].id !== rec.id) continue;
    const lead = await deps.crm.getLead(rec.zohoLeadId).catch(() => null);
    if (!lead) continue;
    picked++;
    const pocName = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
    const fresh = await applyClayFacts(deps, lead, triage(lead, deps.config).companyDomain, rec.data!, pocName);
    if (fresh === rec.data) { failures++; continue; } // Clay busy, down or out of room: tried again another day
    failures = 0;
    // Only Clay's fields are written, onto the record as it is now: the lookup can take a while, and something else
    // (a re-check, an import) may have saved this research meanwhile.
    const cur = await deps.stores.research.get(rec.id);
    if (!cur?.data) continue;
    await deps.stores.research.setData(rec.id, { ...cur.data, clayCheckedAt: fresh.clayCheckedAt,
      ...(fresh.clayPoc ? { clayPoc: fresh.clayPoc } : {}), ...(fresh.clayCompany ? { clayCompany: fresh.clayCompany } : {}) });
    if (fresh.clayPoc !== rec.data!.clayPoc || fresh.clayCompany !== rec.data!.clayCompany) found.push(rec.zohoLeadId);
  }
  // noPdl: the re-check by id would otherwise ask People Data Labs (and the paid job check) about leads Clay did not settle.
  const r = found.length ? await regateHeld(deps, { force: true, noEnrich: true, factCheck: true, noPdl: true, ids: found }) : { nowPass: [] as string[] };
  deps.log.info({ picked, found: found.length, nowPass: r.nowPass.length }, "clay daily step");
  return { picked, found: found.length, nowPass: r.nowPass.length };
}

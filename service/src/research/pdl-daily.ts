/**
 * Daily People Data Labs step (7 Dec 2026): a few held leads whose only hold reason is the unknown role (newest research first) go
 * through the re-check by id, which asks PDL (free plan, PDL_MONTHLY_CAP matches a month) and, when PDL has the contact at another
 * employer, the AI job check (paid, JOB_CHECK_DAILY_CAP a day). A lead that a clear title releases passes like any re-check.
 * PDL_DAILY_LEADS a day (10: about 1-2 matches) works through the backlog (288 on 7 Dec) inside the free plan. Once a day.
 */
import type { Deps } from "../deps.js";
import { heldOnlyForRole, PDL_VERSION } from "./pdl.js";
import { regateHeld } from "./regate.js";

export async function pdlDaily(deps: Deps): Promise<{ picked: number; nowPass: number }> {
  const n = deps.env.PDL_DAILY_LEADS ?? 10;
  if (!deps.pdl || n <= 0 || (deps.env.PDL_MONTHLY_CAP ?? 90) <= 0) return { picked: 0, nowPass: 0 };
  // The month's matches are used up: nothing to ask until next month.
  const used = Number((await deps.stores.kv.get(`pdl:matches:${deps.clock.now().toISOString().slice(0, 7)}`)) ?? 0) || 0;
  if (used >= (deps.env.PDL_MONTHLY_CAP ?? 90)) return { picked: 0, nowPass: 0 };
  const guard = `pdl:daily:${deps.clock.now().toISOString().slice(0, 10)}`;
  if (await deps.stores.kv.get(guard)) return { picked: 0, nowPass: 0 };
  await deps.stores.kv.set(guard, "1");
  const since = new Date(deps.clock.now().getTime() - 365 * 86_400_000).toISOString();
  const retryAfter = new Date(deps.clock.now().getTime() - 30 * 86_400_000).toISOString();
  const latest = new Map<string, Awaited<ReturnType<typeof deps.stores.research.sampleDone>>[number]>();
  for (const r of await deps.stores.research.sampleDone(since, 20_000)) {
    const cur = latest.get(r.zohoLeadId);
    if (!cur || r.requestedAt > cur.requestedAt) latest.set(r.zohoLeadId, r);
  }
  const ids = [...latest.values()]
    .filter((r) => r.gate?.outcome === "hold" && !r.gate.review && heldOnlyForRole(r.gate.reasons)
      && (!r.data?.pdlCheckedAt || (r.data.pdlVersion ?? 1) < PDL_VERSION) && !(r.data?.pdlTriedAt && r.data.pdlTriedAt > retryAfter))
    .sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1))
    .slice(0, n).map((r) => r.zohoLeadId);
  if (!ids.length) return { picked: 0, nowPass: 0 };
  const r = await regateHeld(deps, { force: true, noEnrich: true, ids });
  // Picked but PDL could not be asked (one-word name, no company, a PDL error): give the place to other leads for 30 days.
  for (const id of ids) {
    const rec = (await deps.stores.research.forLead(id, 1))[0];
    if (rec?.data && rec.status === "done" && !(rec.data.pdlCheckedAt && (rec.data.pdlVersion ?? 1) >= PDL_VERSION))
      await deps.stores.research.setData(rec.id, { ...rec.data, pdlTriedAt: deps.clock.now().toISOString() });
  }
  deps.log.info({ picked: ids.length, nowPass: r.nowPass.length }, "pdl daily step");
  return { picked: ids.length, nowPass: r.nowPass.length };
}

/**
 * Hides what Sales OS itself wrote to the CRM when leads are read back (wraps the CRM below the local overlay):
 *  - the CRM moves a lead's "last activity" on every edit, so a push would look like contact with the lead: the time from before our
 *    pushes is given back until something newer happens;
 *  - a title, LinkedIn or company size we filled from our research must not come back as if the lead had told us (it would then count
 *    as a second source in the gate).
 * modifiedAt is left alone: the copy of the CRM pages by it.
 */
import type { CrmPort, CrmPushRow, CrmPushStore, ListedLead } from "../ports/index.js";
import type { Lead } from "../schemas/canonical.js";

/** A write whose answer never came back is recognised by its time: from a little before it started to a minute after. */
const OPEN_BEFORE_MS = 5_000, OPEN_AFTER_MS = 60_000;

/** This time on the lead is one of our own writes. */
export function isOwnWrite(at: string | undefined, row: Pick<CrmPushRow, "crmModifiedAt" | "startedAt">): boolean {
  const t = at ? Date.parse(at) : NaN, done = row.crmModifiedAt ? Date.parse(row.crmModifiedAt) : NaN, started = row.startedAt ? Date.parse(row.startedAt) : NaN;
  return Math.abs(t - done) <= 2000 || (t >= started - OPEN_BEFORE_MS && t <= started + OPEN_AFTER_MS);
}

export function hideOwnPush<T extends Lead | ListedLead>(l: T, row: CrmPushRow | undefined): T {
  if (!row) return l;
  const out = { ...l } as T & Record<string, unknown>;
  if (isOwnWrite(l.lastActivityAt, row)) {
    if (row.savedActivityAt) out.lastActivityAt = row.savedActivityAt as never;
    else delete (out as Record<string, unknown>).lastActivityAt;
  }
  if (row.savedModifiedAt && isOwnWrite(l.modifiedAt, row)) (out as Record<string, unknown>).touchedAt = row.savedModifiedAt;
  for (const k of ["title", "linkedinUrl", "employeeCount"] as const) if ((row.filled[k] !== undefined && (l as Record<string, unknown>)[k] === row.filled[k]) || (row.filling?.[k] !== undefined && (l as Record<string, unknown>)[k] === row.filling[k])) delete (out as Record<string, unknown>)[k];
  return out;
}

export function withoutOwnPushes(crm: CrmPort, store: () => CrmPushStore | undefined): CrmPort {
  const fix = async <T extends Lead | ListedLead>(items: T[]): Promise<T[]> => {
    const s = store();
    if (!s || !items.length) return items;
    const rows = new Map((await s.get(items.map((l) => l.id))).map((r) => [r.leadId, r]));
    return rows.size ? items.map((l) => hideOwnPush(l, rows.get(l.id))) : items;
  };
  const getLead: CrmPort["getLead"] = async (id) => { const l = await crm.getLead(id); return l ? (await fix([l]).catch(() => [l]))[0]! : l; };
  const listLeads: CrmPort["listLeads"] = async (o) => { const r = await crm.listLeads(o); return { ...r, items: await fix(r.items) }; };
  return new Proxy(crm, {
    get(t, p) {
      if (p === "getLead") return getLead;
      if (p === "listLeads") return listLeads;
      const v = Reflect.get(t, p, t) as unknown;
      return typeof v === "function" && p !== "constructor" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

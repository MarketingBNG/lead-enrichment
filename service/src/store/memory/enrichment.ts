/** In-memory EnrichmentStore. Every check-and-mutate runs without an await in between (atomic on one event loop). */
import type {
  Clock, CreditProvider, EnrichmentProvider, EnrichmentReason, EnrichmentRecord, EnrichmentStatus, EnrichmentStore, IdGen,
} from "../../ports/index.js";

import { dataHasContact } from "../../enrichment/profile.js";

const clone = <T>(v: T): T => structuredClone(v);
const newestFirst = (a: EnrichmentRecord, b: EnrichmentRecord) => b.requestedAt.localeCompare(a.requestedAt) || b.id.localeCompare(a.id);

export function createMemoryEnrichmentStore(clock: Clock, ids: IdGen): EnrichmentStore {
  const rows = new Map<string, EnrichmentRecord>();
  const byKey = new Map<string, string>();
  const credits = new Map<string, number>(); // provider|day|bucket -> used
  const ck = (p: string, d: string, b: string) => `${p}|${d}|${b}`;

  return {
    async createRequest(r) {
      const existing = byKey.get(r.requestKey);
      if (existing) return { record: clone(rows.get(existing)!), created: false };
      const rec: EnrichmentRecord = {
        id: ids.next("enr"), zohoLeadId: r.zohoLeadId, provider: r.provider, status: "requested",
        requestKey: r.requestKey, reason: r.reason, day: r.day, requestedAt: clock.now().toISOString(),
        ...(r.requestedBy ? { requestedBy: r.requestedBy } : {}),
      };
      rows.set(rec.id, rec);
      byKey.set(rec.requestKey, rec.id);
      return { record: clone(rec), created: true };
    },
    async get(id) { const r = rows.get(id); return r ? clone(r) : null; },
    async byRequestKey(key) { const id = byKey.get(key); return id ? clone(rows.get(id)!) : null; },
    async complete(id, r) {
      const cur = rows.get(id);
      if (!cur || cur.status !== "requested") return null;
      cur.status = r.status;
      cur.completedAt = clock.now().toISOString();
      if (r.data !== undefined) cur.data = clone(r.data);
      if (r.error !== undefined) cur.error = r.error;
      return clone(cur);
    },
    async forLead(leadId, limit = 50) {
      return [...rows.values()].filter((r) => r.zohoLeadId === leadId).sort(newestFirst).slice(0, limit).map(clone);
    },
    async forLeads(leadIds, opts) {
      const set = new Set(leadIds);
      const out: Record<string, EnrichmentRecord[]> = {};
      for (const r of [...rows.values()].sort(newestFirst)) {
        if (!set.has(r.zohoLeadId)) continue;
        const c = clone(r);
        if (opts?.slim && c.data) delete c.data.raw;
        (out[r.zohoLeadId] ??= []).push(c);
      }
      return out;
    },
    async reserveCredit(provider, day, bucket, cap) {
      const k = ck(provider, day, bucket);
      const used = credits.get(k) ?? 0;
      if (cap <= 0 || used >= cap) return false;
      credits.set(k, used + 1);
      return true;
    },
    async releaseCredit(provider, day, bucket) {
      const k = ck(provider, day, bucket);
      credits.set(k, Math.max(0, (credits.get(k) ?? 0) - 1));
    },
    async creditsUsed(day) {
      const out: { provider: CreditProvider; bucket: EnrichmentReason; used: number }[] = [];
      for (const [k, used] of credits) {
        const [provider, d, bucket] = k.split("|");
        if (d === day) out.push({ provider: provider as CreditProvider, bucket: bucket as EnrichmentReason, used });
      }
      return out;
    },
    async creditsUsedInRange(from, to) {
      const sums = new Map<string, number>();
      for (const [k, used] of credits) {
        const [provider, d] = k.split("|") as [string, string];
        if (d >= from && d < to) sums.set(provider, (sums.get(provider) ?? 0) + used);
      }
      return [...sums].map(([provider, used]) => ({ provider: provider as CreditProvider, used }));
    },
    async markDispatched(id) {
      const cur = rows.get(id);
      if (!cur || cur.status !== "requested" || cur.dispatchedAt) return false;
      cur.dispatchedAt = clock.now().toISOString();
      return true;
    },
    async clearDispatched(id) { const cur = rows.get(id); if (cur) delete cur.dispatchedAt; },
    async countRequestedBy(by, day, reason) {
      const out: Partial<Record<EnrichmentProvider, number>> = {};
      for (const r of rows.values()) if (r.requestedBy === by && r.day === day && r.reason === reason) out[r.provider] = (out[r.provider] ?? 0) + 1;
      return out;
    },
    async leadsEnrichedInRange(fromIso, toIso) {
      return new Set([...rows.values()].filter((r) => r.status === "done" && dataHasContact(r.data) && r.completedAt && r.completedAt >= fromIso && r.completedAt < toIso).map((r) => r.zohoLeadId)).size;
    },
    async countByStatus() {
      const out: Record<EnrichmentStatus, number> = { requested: 0, done: 0, not_found: 0, failed: 0 };
      for (const r of rows.values()) out[r.status]++;
      return out;
    },
  };
}

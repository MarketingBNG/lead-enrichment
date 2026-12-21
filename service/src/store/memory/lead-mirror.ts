/** In-memory LeadMirrorStore. Semantics match store/postgres/lead-mirror.ts (see test/store/contract.ts). */
import type { LeadMirrorQuery, LeadMirrorStore, ListedLead } from "../../ports/index.js";
import { isFresh, mirrorColumns, searchWords, type MirrorColumns } from "../lead-mirror-shared.js";

const last10 = (v: string) => v.replace(/\D/g, "").slice(-10);
const clone = <T>(v: T): T => structuredClone(v);
interface Row { lead: ListedLead; cols: MirrorColumns; syncedAt: string }

function matches(lead: ListedLead, c: MirrorColumns, o: LeadMirrorQuery, s: string[]): boolean {
  const t = (v: string) => new Date(v).toISOString();
  return (!o.status || (o.status === "-" ? c.status === null : c.status === o.status))
    && (!o.excludeStatuses?.length || c.status === null || !o.excludeStatuses.includes(c.status))
    && (!o.includeStatuses?.length || c.status === null || o.includeStatuses.includes(c.status))
    && (!o.excludeConverted || !c.converted)
    && (!o.onlyConverted || c.converted)
    && (!o.leadSource || (o.leadSource === "-" ? !lead.leadSource : lead.leadSource === o.leadSource))
    && (!o.ownerId || c.ownerId === o.ownerId)
    && (!o.ownerIds || (c.ownerId !== null && o.ownerIds.includes(c.ownerId)))
    && (!o.ids || o.ids.includes(c.id))
    && (!o.dealIds || (typeof lead.dealId === "string" && o.dealIds.includes(lead.dealId)))
    && (!o.createdAfter || (c.createdAt !== null && c.createdAt > t(o.createdAfter)))
    && (!o.createdBefore || (c.createdAt !== null && c.createdAt < t(o.createdBefore)))
    && (!o.modifiedAfter || (c.modifiedAt !== null && c.modifiedAt > t(o.modifiedAfter)))
    && s.every((w) => c.search.includes(w));
}

export function createMemoryLeadMirrorStore(): LeadMirrorStore {
  const rows = new Map<string, Row>();
  return {
    async upsertMany(leads, syncedAt) {
      for (const l of leads) {
        const cols = mirrorColumns(l);
        const cur = rows.get(l.id);
        if (!cur) rows.set(l.id, { lead: clone(l), cols, syncedAt });
        else {
          if (isFresh(cols.modifiedAt, cur.cols.modifiedAt)) { cur.lead = clone(l); cur.cols = cols; }
          if (syncedAt > cur.syncedAt) cur.syncedAt = syncedAt;
        }
      }
      return leads.length;
    },
    async setStatus(ids, status) {
      let n = 0;
      for (const id of ids) {
        const r = rows.get(id);
        if (!r) continue;
        if (status) r.lead.rawStatus = status; else delete r.lead.rawStatus;
        r.cols = { ...r.cols, status };
        n++;
      }
      return n;
    },
    async query(o) {
      const s = searchWords(o.search);
      const list = [...rows.values()].filter((r) => matches(r.lead, r.cols, o, s));
      const dir = o.order === "created_asc" || o.order === "modified_asc" ? 1 : -1;
      const key = (r: Row) => (o.order === "modified_asc" ? r.cols.modifiedAt : r.cols.createdAt);
      // Same order as SQL: ORDER BY <time> <dir>, id <dir> (Postgres default: a missing time sorts as the largest value).
      list.sort((a, b) => {
        const x = key(a), y = key(b);
        if (x !== y) return dir * (x === null ? 1 : y === null ? -1 : x < y ? -1 : 1);
        return dir * (a.cols.id < b.cols.id ? -1 : a.cols.id > b.cols.id ? 1 : 0);
      });
      const offset = Math.max(parseInt(o.cursor ?? "0", 10) || 0, 0);
      const limit = Math.max(o.limit, 1);
      const items = list.slice(offset, offset + limit).map((r) => {
        const l = clone(r.lead) as unknown as Record<string, unknown>;
        for (const k of o.omit ?? []) delete l[k];
        return l as unknown as ListedLead;
      });
      return { items, nextCursor: offset + limit < list.length ? String(offset + limit) : null };
    },
    async count() { return rows.size; },
    async byPhoneDigits(digits) {
      const want = new Set(digits.map(last10).filter((d) => d.length === 10));
      if (!want.size) return [];
      return [...rows.values()].filter((r) => want.has(last10(r.lead.phone ?? ""))).map((r) => clone(r.lead)).slice(0, 20);
    },
    async sourceCounts() {
      const m = new Map<string | null, number>();
      for (const r of rows.values()) {
        if (r.cols.converted) continue;
        const s = typeof r.lead.leadSource === "string" && r.lead.leadSource.trim() ? r.lead.leadSource : null;
        m.set(s, (m.get(s) ?? 0) + 1);
      }
      return [...m].map(([source, n]) => ({ source, n }));
    },
    async statusOwnerCounts() {
      const m = new Map<string, { status: string | null; ownerId: string | null; converted: boolean; n: number }>();
      for (const r of rows.values()) {
        const k = JSON.stringify([r.cols.status, r.cols.ownerId, r.cols.converted]);
        const e = m.get(k) ?? { status: r.cols.status, ownerId: r.cols.ownerId, converted: r.cols.converted, n: 0 };
        e.n++;
        m.set(k, e);
      }
      return [...m.values()];
    },
    async countConverted() { return [...rows.values()].filter((r) => r.cols.converted).length; },
    async countStale(beforeIso) { return [...rows.values()].filter((r) => r.syncedAt < beforeIso).length; },
    async staleIds(beforeIso, limit) { return [...rows.values()].filter((r) => r.syncedAt < beforeIso).map((r) => r.cols.id).sort().slice(0, limit); },
    async deleteStaleIds(ids, beforeIso) {
      let n = 0;
      for (const id of ids) { const r = rows.get(id); if (r && r.syncedAt < beforeIso) { rows.delete(id); n++; } }
      return n;
    },
  };
}

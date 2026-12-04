/** In-memory StatusLogStore. Semantics match store/postgres/status-log.ts. */
import type { StatusChange, StatusLogStore } from "../../ports/index.js";

export function createMemoryStatusLogStore(): StatusLogStore {
  const rows: StatusChange[] = [];
  const key = (c: StatusChange) => `${c.leadId}|${c.changedAt}|${c.from ?? ""}|${c.to ?? ""}`;
  const seen = new Set<string>();
  const newestFirst = (a: StatusChange, b: StatusChange) => b.changedAt.localeCompare(a.changedAt);
  return {
    async append(changes) {
      for (const c of changes) {
        const k = key({ ...c, changedAt: new Date(c.changedAt).toISOString() });
        if (seen.has(k)) continue;
        seen.add(k);
        rows.push({ ...c, changedAt: new Date(c.changedAt).toISOString(), detectedAt: new Date(c.detectedAt).toISOString() });
      }
    },
    async forLead(leadId, limit = 50) {
      return rows.filter((r) => r.leadId === leadId).sort(newestFirst).slice(0, limit).map((r) => ({ ...r }));
    },
    async firstAt() {
      return rows.length ? rows.reduce((m, r) => (r.changedAt < m ? r.changedAt : m), rows[0]!.changedAt) : null;
    },
    async between(fromIso, toIso, limit = 5000) {
      const f = new Date(fromIso).toISOString(), t = new Date(toIso).toISOString();
      return rows.filter((r) => r.changedAt >= f && r.changedAt < t).sort(newestFirst).slice(0, limit).map((r) => ({ ...r }));
    },
  };
}

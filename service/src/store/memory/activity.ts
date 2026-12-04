/** In-memory ActivityStore. Semantics match store/postgres/activity.ts. */
import type { ActivityEntry, ActivityQuery, ActivityStore } from "../../ports/index.js";

export const ACTIVITY_MAX_LIMIT = 200;
export const ACTIVITY_DEFAULT_LIMIT = 50;

export function createMemoryActivityStore(): ActivityStore {
  let seq = 0;
  const rows: Array<{ seq: number; e: ActivityEntry }> = [];
  const ids = new Set<string>();
  const copy = (e: ActivityEntry): ActivityEntry => ({ ...e, details: e.details ? structuredClone(e.details) : null });
  const iso = (s: string) => new Date(s).toISOString();
  return {
    async append(entries) {
      for (const e of entries) {
        if (ids.has(e.id)) continue;
        ids.add(e.id);
        rows.push({ seq: ++seq, e: { ...copy(e), at: iso(e.at) } });
      }
    },
    async list(q: ActivityQuery) {
      const limit = Math.min(ACTIVITY_MAX_LIMIT, Math.max(1, Math.trunc(q.limit ?? ACTIVITY_DEFAULT_LIMIT)));
      const from = q.from ? iso(q.from) : undefined, to = q.to ? iso(q.to) : undefined;
      const before = q.before !== undefined ? Number(q.before) : undefined;
      const text = q.q?.trim().toLowerCase();
      const hit = rows.filter(({ seq: s, e }) =>
        (before === undefined || s < before) && (!from || e.at >= from) && (!to || e.at <= to)
        && (!q.actor || e.actorId === q.actor) && (!q.type || e.actorType === q.type)
        && (!q.action || e.action.startsWith(q.action)) && (!q.lead || e.recordId === q.lead) && (!q.failed || !e.ok)
        && (!text || [e.label, e.recordName, e.actorName, e.actorId].some((v) => v?.toLowerCase().includes(text))));
      hit.sort((a, b) => b.seq - a.seq);
      const page = hit.slice(0, limit);
      return { items: page.map((r) => copy(r.e)), next: hit.length > limit ? String(page[page.length - 1]!.seq) : null };
    },
    async people(sinceIso) {
      const since = iso(sinceIso);
      const m = new Map<string, { actorType: ActivityEntry["actorType"]; actorId: string; actorName: string | null; count: number; last: number }>();
      for (const { seq: s, e } of rows) {
        if (e.at < since) continue;
        const k = `${e.actorType}|${e.actorId}`;
        const p = m.get(k) ?? { actorType: e.actorType, actorId: e.actorId, actorName: null, count: 0, last: 0 };
        p.count++;
        if (e.actorName && s >= p.last) { p.actorName = e.actorName; p.last = s; }
        m.set(k, p);
      }
      return [...m.values()].sort((a, b) => b.count - a.count || a.actorId.localeCompare(b.actorId))
        .map(({ actorType, actorId, actorName, count }) => ({ actorType, actorId, actorName, count }));
    },
    async lastAt(actorId, action) {
      let best: string | null = null;
      for (const { e } of rows) if (e.actorId === actorId && (!action || e.action === action) && (!best || e.at > best)) best = e.at;
      return best;
    },
    async prune(beforeIso) {
      const cut = iso(beforeIso);
      let n = 0;
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.e.at < cut) { ids.delete(rows[i]!.e.id); rows.splice(i, 1); n++; }
      return n;
    },
  };
}

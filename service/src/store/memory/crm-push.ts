/** In-memory CrmPushStore. Semantics match store/postgres/crm-push.ts. */
import { CRM_PUSH_STUCK, type CrmPushRow, type CrmPushStore } from "../../ports/index.js";

export function createMemoryCrmPushStore(): CrmPushStore {
  const m = new Map<string, CrmPushRow>();
  const iso = (s: string) => new Date(s).toISOString();
  return {
    async mark(ids, at) {
      for (const id of new Set(ids)) { const r = m.get(id); m.set(id, { ...(r ?? { leadId: id, fails: 0, filled: {} }), dirtyAt: r?.dirtyAt && r.dirtyAt > iso(at) ? r.dirtyAt : iso(at) }); }
    },
    async due(now, limit) {
      return [...m.values()].filter((r) => r.dirtyAt && (!r.nextTryAt || r.nextTryAt <= iso(now)))
        .sort((a, b) => a.fails - b.fails || b.dirtyAt!.localeCompare(a.dirtyAt!) || a.leadId.localeCompare(b.leadId)).slice(0, Math.max(0, limit)).map((r) => structuredClone(r));
    },
    async get(ids) { return ids.flatMap((id) => { const r = m.get(id); return r ? [structuredClone(r)] : []; }); },
    async filled(after, limit) { return [...m.values()].filter((r) => r.leadId > after && Object.keys(r.filled).length).sort((a, b) => (a.leadId < b.leadId ? -1 : 1)).slice(0, Math.max(0, limit)).map((r) => structuredClone(r)); },
    async save(row, sentUpTo) {
      const cur = m.get(row.leadId);
      const { dirtyAt: _d, ...rest } = structuredClone(row);
      const dirty = cur?.dirtyAt && !(sentUpTo && cur.dirtyAt <= iso(sentUpTo)) ? cur.dirtyAt : undefined;
      m.set(row.leadId, { ...rest, ...(dirty ? { dirtyAt: dirty } : {}) });
    },
    async stats() {
      const all = [...m.values()], w = all.filter((r) => r.dirtyAt);
      return { waiting: w.length, sent: all.filter((r) => r.pushedAt).length, failing: w.filter((r) => r.fails > 0).length, stuck: w.filter((r) => r.fails >= CRM_PUSH_STUCK).length, oldestWaiting: w.map((r) => r.dirtyAt!).sort()[0] ?? null,
        errors: w.filter((r) => r.error).slice(0, 10).map((r) => ({ leadId: r.leadId, error: r.error! })) };
    },
  };
}

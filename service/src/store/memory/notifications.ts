/** In-memory NotificationStore. Semantics match store/postgres/notifications.ts. */
import type { NotificationEntry, NotificationStore } from "../../ports/index.js";

export function createMemoryNotificationStore(): NotificationStore {
  let seq = 0;
  const rows: Array<{ seq: number; n: NotificationEntry }> = [];
  const ids = new Set<string>();
  const iso = (s: string) => new Date(s).toISOString();
  const newestFirst = (a: { seq: number; n: NotificationEntry }, b: { seq: number; n: NotificationEntry }) =>
    a.n.at < b.n.at ? 1 : a.n.at > b.n.at ? -1 : b.seq - a.seq;
  return {
    async add(n) {
      if (ids.has(n.id)) return;
      ids.add(n.id);
      rows.push({ seq: ++seq, n: { ...n, at: iso(n.at) } });
    },
    async list(recipients, limit) {
      const set = new Set(recipients);
      return rows.filter((r) => set.has(r.n.recipient)).sort(newestFirst).slice(0, Math.max(0, limit)).map((r) => ({ ...r.n }));
    },
    async countSince(recipients, sinceIso) {
      const set = new Set(recipients), since = sinceIso ? iso(sinceIso) : null;
      return rows.filter((r) => set.has(r.n.recipient) && (!since || r.n.at > since)).length;
    },
    async prune(beforeIso) {
      const before = iso(beforeIso);
      let n = 0;
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.n.at < before) { ids.delete(rows[i]!.n.id); rows.splice(i, 1); n++; }
      return n;
    },
  };
}

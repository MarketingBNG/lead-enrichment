/** Postgres NotificationStore (table notifications). Semantics match store/memory/notifications.ts. */
import type { NotificationEntry, NotificationStore } from "../../ports/index.js";
import { raw, type Db, type Row } from "./pool.js";

const toEntry = (r: Row): NotificationEntry => ({
  id: String(r.id), recipient: String(r.recipient), message: String(r.message), link: (r.link as string | null) ?? null,
  at: new Date(r.at as string).toISOString(),
});

export function createPgNotificationStore(db: Db): NotificationStore {
  const { rows, exec } = raw(db);
  return {
    async add(n) {
      await exec(`INSERT INTO notifications (id, recipient, message, link, at) VALUES ($1, $2, $3, $4, $5::timestamptz) ON CONFLICT (id) DO NOTHING`,
        n.id, n.recipient, n.message, n.link, n.at);
    },
    async list(recipients, limit) {
      if (!recipients.length || limit <= 0) return [];
      const r = await rows(`SELECT id, recipient, message, link, at FROM notifications WHERE recipient = ANY($1::text[]) ORDER BY at DESC, seq DESC LIMIT $2`,
        recipients, Math.trunc(limit));
      return r.map(toEntry);
    },
    async countSince(recipients, sinceIso) {
      if (!recipients.length) return 0;
      const r = await rows<{ n: number }>(`SELECT count(*)::int AS n FROM notifications WHERE recipient = ANY($1::text[]) AND ($2::timestamptz IS NULL OR at > $2::timestamptz)`,
        recipients, sinceIso);
      return Number(r[0]?.n ?? 0);
    },
    async prune(beforeIso) {
      return Number(await exec(`DELETE FROM notifications WHERE at < $1::timestamptz`, beforeIso));
    },
  };
}

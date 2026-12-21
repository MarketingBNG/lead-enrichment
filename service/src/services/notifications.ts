/**
 * In-app notifications (8 Dec 2026). Every notification Sales OS sends (follow-up due, allocation, reviews, stale records, budget
 * alerts, failed events ...) is stored for the bell in the console, besides the chat webhook (ALERT_WEBHOOK_URL) when that is set.
 * Before this, with no webhook set, notifications only reached the server log and nobody saw them.
 *
 * Senders name the recipient as a person's email, a Zoho user id, or a group ("managers", "ops"). A person reads what was sent to
 * their email, their Zoho user id, and the groups of their role. One message to one recipient is stored once a day, so retries
 * and daily repeats (a stale record) do not pile up. Read state is one "seen up to" time per person (kv): opening the bell marks
 * everything read. Kept 90 days.
 */
import { createHash } from "node:crypto";
import type { Clock, KvStore, Logger, Notifier, NotificationStore } from "../ports/index.js";

export const NOTIFICATION_KEEP_DAYS = 90;
export const NOTIFICATION_LIST_MAX = 50;
const MESSAGE_MAX = 1000, LINK_MAX = 2000;

interface InAppDeps { stores: { notifications?: NotificationStore; kv: KvStore }; clock: Clock; log: Logger }

/** The stored form of a recipient: emails in lower case, everything else as given (trimmed). */
export function recipientKey(r: string): string {
  const t = String(r ?? "").trim();
  return t.includes("@") ? t.toLowerCase() : t;
}

export function notificationId(recipient: string, message: string, day: string): string {
  return "ntf_" + createHash("sha256").update(`${recipient}\n${message}\n${day}`).digest("hex").slice(0, 32);
}

/** Who a person is for notifications: their email, Zoho user id, and the groups of their role. */
export function recipientsFor(u: { id: string; email?: string; zohoUserId?: string; role: string }): string[] {
  const out = new Set<string>();
  if (u.email) out.add(recipientKey(u.email));
  if (u.zohoUserId) out.add(u.zohoUserId);
  if (!u.email && !u.id.startsWith("api:")) out.add(recipientKey(u.id));
  // "managers": lead and rep alerts across every department; "all-managers": company-wide news that names no lead (spend warnings),
  // read by department managers too. A department manager reads "dept:<id>" instead of "managers" (routes/notifications.ts).
  if (u.role === "manager" || u.role === "ops_admin") { out.add("managers"); out.add("all-managers"); }
  if (u.role === "ops_admin") out.add("ops");
  out.delete("");
  return [...out];
}

/** The kv key of a person's "seen up to" time. */
export const seenKey = (u: { id: string; email?: string }) => `notif:seen:${recipientKey(u.email ?? u.id)}`;

/**
 * Stores each notification for the bell, then hands it to `next` (the chat webhook or the log). Never throws: a notification
 * never fails the work that sent it. `deps` is read when a notification is sent (the stores are built after the notifier).
 */
export function inAppNotifier(deps: () => InAppDeps, next: Notifier): Notifier {
  return {
    async notify(userId, message, link) {
      try {
        const d = deps();
        const store = d.stores.notifications;
        const recipient = recipientKey(userId);
        if (store && recipient) {
          const now = d.clock.now();
          const day = now.toISOString().slice(0, 10);
          const msg = String(message ?? "").slice(0, MESSAGE_MAX);
          await store.add({ id: notificationId(recipient, msg, day), recipient, message: msg, link: link ? String(link).slice(0, LINK_MAX) : null, at: now.toISOString() });
          // Once a day: drop notifications older than NOTIFICATION_KEEP_DAYS.
          const guard = `notif:pruned:${day}`;
          if (!(await d.stores.kv.get(guard))) {
            await store.prune(new Date(now.getTime() - NOTIFICATION_KEEP_DAYS * 86_400_000).toISOString());
            await d.stores.kv.set(guard, "1"); // after the prune: a failed one is tried again with the next notification
          }
        }
      } catch (err) {
        try { deps().log.warn({ err: String(err), userId }, "in-app notification not stored"); } catch { /* ignore */ }
      }
      // A department copy ("dept:<id>") is for the bell only: the chat webhook already got the original.
      if (String(userId).startsWith("dept:")) return;
      await Promise.resolve(next.notify(userId, message, link)).catch(() => undefined);
    },
  };
}

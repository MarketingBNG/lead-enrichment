/** Notifiers: log-only, and an incoming-webhook poster (Zoho Cliq / Slack style {text}). */
import type { Logger, Notifier } from "../../ports/index.js";

export function logNotifier(log: Logger): Notifier {
  return {
    async notify(userId, message, link) {
      log.info({ userId, link, notify: true }, message);
    },
  };
}

export interface WebhookNotifierOptions { url: string; fetch: typeof fetch; log: Logger }

export function webhookNotifier(opts: WebhookNotifierOptions): Notifier {
  return {
    async notify(userId, message, link) {
      const text = link ? `${message}\n${link}` : message;
      try {
        const res = await opts.fetch(opts.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text, userId, ...(link ? { link } : {}) }),
        });
        if (!res.ok) opts.log.warn({ status: res.status, userId }, "notify webhook non-2xx");
      } catch (err) {
        // Best-effort: a failed notification never fails the business flow.
        opts.log.warn({ err: String(err), userId }, "notify webhook failed");
      }
    },
  };
}

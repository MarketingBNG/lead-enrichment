/** In-app notifications (the bell): any signed-in person reads their own (see services/notifications.ts). */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { scopeOf } from "../../services/dept-scope.js";
import { requireRole } from "../auth.js";
import { NOTIFICATION_LIST_MAX, recipientsFor, seenKey } from "../../services/notifications.js";
import { HttpError, type RouteCtx } from "../types.js";

export function registerNotifications(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  const anyone = { preHandler: requireRole("salesperson", "manager", "ops_admin") };
  const seenAt = async (u: NonNullable<import("fastify").FastifyRequest["user"]>) => (await deps.stores.kv.get(seenKey(u))) ?? null;
  /**
   * Whose notifications the person reads. The "managers" group carries every department's lead and rep names, so a manager
   * placed in a department does not read it (nor when their department cannot be checked): only their own.
   */
  const recipients = async (req: FastifyRequest): Promise<string[]> => {
    const who = recipientsFor(req.user!);
    if (req.user!.role !== "manager") return who;
    const s = await scopeOf(deps, req).catch(() => null);
    if (s?.all) return who;
    // Their own departments' alerts instead of every department's.
    return [...who.filter((r) => r !== "managers"), ...(s ? s.departmentIds.map((id) => `dept:${id}`) : [])];
  };

  /** Newest first, with how many are unread (newer than the last time the person opened the bell). */
  api.get<{ Querystring: { limit?: string } }>("/notifications", anyone, async (req) => {
    const u = req.user!;
    const raw = req.query.limit;
    const n = raw === undefined || raw === "" ? 30 : Number(raw);
    if (!Number.isInteger(n)) throw new HttpError(400, "invalid", { message: "limit must be a whole number" });
    const store = deps.stores.notifications;
    if (!store) return { items: [], unread: 0, seenAt: null };
    const who = await recipients(req), seen = await seenAt(u);
    const [items, unread] = await Promise.all([store.list(who, Math.min(NOTIFICATION_LIST_MAX, Math.max(1, n))), store.countSince(who, seen)]);
    return { items: items.map(({ id, message, link, at }) => ({ id, message, link, at, unread: !seen || at > seen })), unread, seenAt: seen };
  });

  /** Just the unread count (the bell asks every minute). */
  api.get("/notifications/unread", anyone, async (req) => {
    const store = deps.stores.notifications;
    if (!store) return { unread: 0 };
    return { unread: await store.countSince(await recipients(req), await seenAt(req.user!)) };
  });

  /**
   * Marks read up to `upTo` (the newest notification the bell showed; default now), never later than now and never back in
   * time. One that arrived after the bell loaded stays unread.
   */
  api.post<{ Body: { upTo?: unknown } | undefined }>("/notifications/seen", anyone, async (req) => {
    const u = req.user!, now = deps.clock.now().toISOString();
    const raw = req.body?.upTo;
    let upTo = now;
    if (raw !== undefined && raw !== null && raw !== "") {
      const t = typeof raw === "string" ? Date.parse(raw) : NaN;
      if (!Number.isFinite(t)) throw new HttpError(400, "invalid", { message: "upTo is not a valid date" });
      upTo = new Date(t).toISOString() < now ? new Date(t).toISOString() : now;
    }
    const prev = await seenAt(u);
    const at = prev && prev > upTo ? prev : upTo;
    await deps.stores.kv.set(seenKey(u), at);
    const store = deps.stores.notifications;
    return { unread: store ? await store.countSince(await recipients(req), at) : 0, seenAt: at };
  });
}

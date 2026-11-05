/** Small helpers shared by the deals/review handlers and review actions. */
import { createHash } from "node:crypto";
import type { Deps } from "../deps.js";
import type { NextAction, RecordRef } from "../schemas/canonical.js";
import type { TaskCreate } from "../ports/index.js";
import type { ReviewItem, ReviewKind } from "../schemas/review.js";
import { createTaskAudited, type WriteCtx } from "../services/writes.js";

export const shortHash = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 12);

export const briefPath = (ref: RecordRef): string => `/brief/${ref.type}/${ref.id}`;
export const briefUrl = (deps: Pick<Deps, "env">, ref: RecordRef): string => `${deps.env.PUBLIC_BASE_URL}/#${briefPath(ref)}`;
export const reviewUrl = (deps: Pick<Deps, "env">, id: string): string => `${deps.env.PUBLIC_BASE_URL}/#/reviews/${id}`;

export function systemCtx(source: string, reason: string): WriteCtx {
  return { actorType: "system", actorId: "sales-os", source, reason };
}
export function humanCtx(by: string, source: string, reason: string): WriteCtx {
  return { actorType: "human", actorId: by, source, reason };
}

/** First active manager (then ops admin): the fallback assignee for unlinked or unowned items. */
export async function firstManagerId(deps: Pick<Deps, "crm">): Promise<string | undefined> {
  const users = (await deps.crm.listUsers()).filter((u) => u.active !== false);
  return users.find((u) => u.role === "manager")?.id ?? users.find((u) => u.role === "ops_admin")?.id;
}

/** Idempotent task creation: skips when an open task of the same type and subject already exists on the record. */
export async function ensureTask(
  deps: Pick<Deps, "crm" | "stores" | "env">, t: TaskCreate, ctx: WriteCtx, open?: NextAction[],
): Promise<NextAction> {
  const tasks = open ?? (await deps.crm.openTasks(t.linked));
  const existing = tasks.find((x) => x.status === "open" && x.type === t.type && x.subject === t.subject);
  if (existing) return existing;
  return createTaskAudited(deps, t, ctx);
}

/** Best-effort notification: a failed notify never fails the handler. */
export async function notifySafe(deps: Pick<Deps, "notifier" | "log">, userId: string | undefined, message: string, link?: string): Promise<void> {
  if (!userId) return;
  try { await deps.notifier.notify(userId, message, link); }
  catch (err) { deps.log.warn({ err: String(err), userId }, "notification failed"); }
}

/** Supersede other pending items of `kind` matching `pred` (e.g. the other conversion proposal for a lead). */
export async function supersedePending(
  deps: Pick<Deps, "stores">, kind: ReviewKind, pred: (r: ReviewItem) => boolean, exceptId?: string,
): Promise<string[]> {
  const pending = await deps.stores.reviews.list({ kind, status: "pending", limit: 1000 });
  const out: string[] = [];
  for (const r of pending) {
    if (r.id === exceptId || !pred(r)) continue;
    await deps.stores.reviews.supersede(r.id);
    out.push(r.id);
  }
  return out;
}

export function addHoursIso(now: Date, h: number): string {
  return new Date(now.getTime() + h * 3600_000).toISOString();
}

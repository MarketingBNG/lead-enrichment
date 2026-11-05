/**
 * Next-action guarantee (spec §10): every active lead/opportunity has an open task and a
 * mirrored nextAction/nextActionAt. Inactive or unmanaged-unknown records are a no-op.
 */
import type { Deps } from "../deps.js";
import type { Lead, NextAction, Opportunity, RecordRef } from "../schemas/canonical.js";
import type { TaskCreate } from "../ports/index.js";
import { isActiveLead, isActiveOpportunity, recoveryTask } from "../core/index.js";
import { createTaskAudited, updateLeadAudited, updateOpportunityAudited, type WriteCtx } from "./writes.js";

export type EnsureNextActionResult =
  | { action: "not_found" }
  | { action: "inactive" }
  | { action: "already_set"; task?: NextAction }
  | { action: "mirrored"; task: NextAction }
  | { action: "created"; task: NextAction };

type NaDeps = Pick<Deps, "crm" | "stores" | "env" | "clock" | "config">;

/** Zoho datetimes carry no milliseconds: compare at second granularity. */
function sameSecond(a: string, b: string): boolean {
  return Math.floor(Date.parse(a) / 1000) === Math.floor(Date.parse(b) / 1000);
}

/** The next action is the open task due soonest; a later task must not hide an overdue one. */
function earliestOpen(tasks: NextAction[]): NextAction | undefined {
  return tasks.filter((t) => t.status === "open").sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))[0];
}

async function fallbackOwner(deps: NaDeps): Promise<string | undefined> {
  const users = await deps.crm.listUsers();
  return users.find((u) => u.role === "manager" && u.active !== false)?.id ?? users.find((u) => u.active !== false)?.id;
}

export async function ensureNextAction(
  deps: NaDeps, ref: RecordRef, ctx: WriteCtx, fallback?: () => TaskCreate,
): Promise<EnsureNextActionResult> {
  let record: Lead | Opportunity | null;
  let active: boolean;
  if (ref.type === "lead") {
    record = await deps.crm.getLead(ref.id);
    active = !!record && isActiveLead(record);
  } else if (ref.type === "opportunity") {
    record = await deps.crm.getOpportunity(ref.id);
    active = !!record && isActiveOpportunity(record);
  } else {
    throw new Error(`ensureNextAction: unsupported record type ${ref.type}`);
  }
  if (!record) return { action: "not_found" };
  if (!active) return { action: "inactive" };

  const open = earliestOpen(await deps.crm.openTasks(ref));
  if (open && record.nextActionAt && sameSecond(record.nextActionAt, open.dueAt)) return { action: "already_set", task: open };

  const mirror = async (t: NextAction) => {
    const patch = { nextAction: t.subject, nextActionAt: t.dueAt };
    if (ref.type === "lead") await updateLeadAudited(deps, ref.id, patch, ctx, record as Lead);
    else await updateOpportunityAudited(deps, ref.id, patch, ctx, record as Opportunity);
  };

  if (open) {
    await mirror(open);
    return { action: "mirrored", task: open };
  }

  let create: TaskCreate;
  if (fallback) create = fallback();
  else {
    const owner = record.ownerId ?? (await fallbackOwner(deps));
    if (!owner) throw new Error(`ensureNextAction: no owner for ${ref.type}:${ref.id}`);
    create = recoveryTask(ref, owner, deps.clock.now(), "active record had no open next action");
  }
  const task = await createTaskAudited(deps, create, ctx);
  await mirror(task);
  return { action: "created", task };
}

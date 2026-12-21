/**
 * Department scope: which leads and people a signed-in user may see and manage.
 * - Admins, API keys, salespeople (who keep their own "own leads" rules) and managers in no department: everything (scope.all).
 * - A manager placed in a department (any slot): only that department's people, i.e. leads they own in the CRM
 *   or that Sales OS allocated to them, plus the manager's own.
 * Role decides powers; the department only narrows what they apply to. Fails closed: if the CRM users cannot be read, a
 * department manager gets an error, not everyone's leads.
 */
import type { FastifyRequest } from "fastify";
import type { Deps } from "../deps.js";
import { HttpError, type SessionUser } from "../http/types.js";
import { departmentOf } from "../core/departments.js";
import type { Assignment } from "../core/allocation.js";
import { loadDepartments } from "./departments.js";
import { loadConfig } from "./allocation.js";

export type Scope =
  | { all: true }
  | { all: false; departmentId: string; departmentName: string; emails: Set<string>; ownerIds: Set<string>; repKeys: Set<string> };

const USERS_TTL = 5 * 60_000;
let usersCache: { at: number; byEmail: Map<string, string> } | null = null;
async function zohoIdsByEmail(deps: Deps): Promise<Map<string, string>> {
  const now = deps.clock.now().getTime();
  if (usersCache && now - usersCache.at < USERS_TTL) return usersCache.byEmail;
  const users = await deps.crm.listUsers(); // throws: callers fail closed
  const byEmail = new Map(users.filter((u) => u.email).map((u) => [u.email!.trim().toLowerCase(), u.id]));
  usersCache = { at: now, byEmail };
  return byEmail;
}
/** Tests: forget the cached CRM users. */
export function resetScopeCache(): void { usersCache = null; }

export async function scopeForUser(deps: Deps, u: SessionUser): Promise<Scope> {
  if (u.role !== "manager" || u.id.startsWith("api:")) return { all: true };
  const doc = await loadDepartments(deps);
  if (!doc.departments.length) return { all: true };
  // Known email and not on the board: nothing to narrow (no CRM call, so a CRM outage never blocks them).
  if (u.email && !departmentOf(doc, u.email)) return { all: true };
  let byEmail: Map<string, string>;
  try { byEmail = await zohoIdsByEmail(deps); }
  catch { throw new HttpError(503, "Could not check your department right now (the CRM users list did not load). Try again in a minute."); }
  // A session without an email (dev sign-in) is matched by its CRM user id.
  const me = u.email?.trim().toLowerCase() || [...byEmail].find(([, id]) => id === (u.zohoUserId ?? u.id))?.[0];
  if (!me) return { all: true };
  const place = departmentOf(doc, me);
  if (!place) return { all: true };
  const d = place.department;
  const emails = new Set([d.head, ...d.managers, ...d.members].filter((x): x is string => !!x));
  emails.add(me);
  const ownerIds = new Set<string>();
  for (const e of emails) { const id = byEmail.get(e); if (id) ownerIds.add(id); }
  if (u.zohoUserId) ownerIds.add(u.zohoUserId);
  const cfg = await loadConfig(deps);
  const repKeys = new Set(cfg.reps.filter((r) => (r.email && emails.has(r.email.trim().toLowerCase())) || (r.zohoUserId && ownerIds.has(r.zohoUserId))).map((r) => r.key));
  return { all: false, departmentId: d.id, departmentName: d.name, emails, ownerIds, repKeys };
}

const memo = new WeakMap<FastifyRequest, Promise<Scope>>();
/** The request's scope, worked out once per request. */
export function scopeOf(deps: Deps, req: FastifyRequest): Promise<Scope> {
  let s = memo.get(req);
  if (!s) {
    const u = req.user;
    s = u ? scopeForUser(deps, u) : Promise.resolve({ all: true } as Scope);
    memo.set(req, s);
  }
  return s;
}

/** A lead is in scope when its CRM owner is in the department, or Sales OS allocated it (open) to someone in it. */
export function leadInScope(scope: Scope, ownerId: string | null | undefined, alloc?: Pick<Assignment, "rep" | "closed"> | null): boolean {
  if (scope.all) return true;
  if (ownerId && scope.ownerIds.has(ownerId)) return true;
  return !!alloc && !alloc.closed && !!alloc.rep && scope.repKeys.has(alloc.rep);
}
export function repInScope(scope: Scope, repKey: string | null | undefined): boolean {
  return scope.all || (!!repKey && scope.repKeys.has(repKey));
}

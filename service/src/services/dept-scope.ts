/**
 * Department scope: which leads and people a signed-in user may see and manage.
 * - Admins, API keys that act for nobody, salespeople (who keep their own "own leads" rules) and managers in no department: everything (scope.all).
 *   A key acting for a named manager gets that manager's scope.
 * - A manager placed in a department (any slot): only that department's people, i.e. leads they own in the CRM
 *   or that Sales OS allocated to them, plus the manager's own.
 * Role decides powers; the department only narrows what they apply to. Fails closed: if the CRM users cannot be read, a
 * department manager gets an error, not everyone's leads.
 */
import type { FastifyRequest } from "fastify";
import type { Deps } from "../deps.js";
import { HttpError, type SessionUser } from "../http/types.js";
import { departmentOf, departmentsOf, type Department } from "../core/departments.js";
import type { Assignment } from "../core/allocation.js";
import { loadDepartments } from "./departments.js";
import { loadConfig } from "./allocation.js";

export type Scope =
  | { all: true }
  /** departmentId / departmentName: the first (or the one picked); departmentIds: every department in this scope (a person may be in several). */
  | { all: false; departmentId: string; departmentName: string; departmentIds: string[]; emails: Set<string>; ownerIds: Set<string>; repKeys: Set<string> };

const USERS_TTL = 5 * 60_000;
let usersCache: { at: number; byEmail: Map<string, string> } | null = null;
async function zohoIdsByEmail(deps: Deps): Promise<Map<string, string>> {
  const now = deps.clock.now().getTime();
  if (usersCache && now - usersCache.at < USERS_TTL) return usersCache.byEmail;
  const users = await deps.crm.listUsers(); // throws: callers fail closed
  // People who left (disabled or deleted in the CRM) still own leads: their ids come from the all-users list (best effort), so a
  // department keeps seeing and reassigning its former members' leads. Active users win when an email appears twice.
  const former = deps.crm.usersAll ? await deps.crm.usersAll().catch(() => []) : [];
  const byEmail = new Map([...former, ...users].filter((u) => u.email).map((u) => [u.email!.trim().toLowerCase(), u.id] as const));
  usersCache = { at: now, byEmail };
  return byEmail;
}
/** Tests: forget the cached CRM users. */
export function resetScopeCache(): void { usersCache = null; }

export async function scopeForUser(deps: Deps, u: SessionUser): Promise<Scope> {
  if (u.role !== "manager") return { all: true };
  // An API key that names nobody is another app acting as itself; one acting for a person (x-act-as or a fixed acts-as email)
  // gets that person's department, never more than they would see in the console.
  if (u.id.startsWith("api:") && !u.email) return { all: true };
  const doc = await loadDepartments(deps);
  if (doc.unreadable) throw new HttpError(503, "The departments board could not be read. Ask an admin to check Admin > Departments.");
  if (!doc.departments.length) return { all: true };
  // Known email and not on the board: nothing to narrow (no CRM call, so a CRM outage never blocks them).
  if (u.email && !departmentOf(doc, u.email)) return { all: true };
  let byEmail: Map<string, string>;
  try { byEmail = await zohoIdsByEmail(deps); }
  catch { throw new HttpError(503, "Could not check your department right now (the CRM users list did not load). Try again in a minute."); }
  // A session without an email (dev sign-in) is matched by its CRM user id.
  const me = u.email?.trim().toLowerCase() || [...byEmail].find(([, id]) => id === (u.zohoUserId ?? u.id))?.[0];
  if (!me) return { all: true };
  const places = departmentsOf(doc, me);
  if (!places.length) return { all: true };
  // In several departments: all of them together.
  return build(deps, places.map((p) => p.department), byEmail, [me], u.zohoUserId ? [u.zohoUserId] : []);
}

async function build(deps: Deps, ds: Department[], byEmail: Map<string, string>, extraEmails: string[] = [], extraOwnerIds: string[] = []): Promise<Scope> {
  const emails = new Set([...ds.flatMap((d) => [d.head, ...d.managers, ...d.members]), ...extraEmails].filter((x): x is string => !!x));
  const ownerIds = new Set<string>(extraOwnerIds);
  for (const e of emails) { const id = byEmail.get(e); if (id) ownerIds.add(id); }
  const cfg = await loadConfig(deps);
  const reps = cfg.reps.filter((r) => (r.email && emails.has(r.email.trim().toLowerCase())) || (r.zohoUserId && ownerIds.has(r.zohoUserId)));
  // A rep matched by email also brings their own CRM id (their Zoho email may differ from their sign-in email).
  for (const r of reps) if (r.zohoUserId) ownerIds.add(r.zohoUserId);
  const repKeys = new Set(reps.map((r) => r.key));
  return { all: false, departmentId: ds[0]!.id, departmentName: ds.map((d) => d.name).join(", "), departmentIds: ds.map((d) => d.id), emails, ownerIds, repKeys };
}

/**
 * Scope for a report: a department manager always gets their own department (the ?department= asked for is ignored);
 * admins and managers in no department get the department they picked, or everything.
 */
export async function reportScope(deps: Deps, req: FastifyRequest, departmentId: string | undefined): Promise<Scope> {
  const own = await scopeOf(deps, req);
  if (!departmentId) return own;
  // A manager in several departments may narrow to one of their own; any other pick is ignored for them.
  if (!own.all && (own.departmentIds.length < 2 || !own.departmentIds.includes(departmentId))) return own;
  const d = (await loadDepartments(deps)).departments.find((x) => x.id === departmentId);
  if (!d) throw new HttpError(404, "unknown_department", { message: "That department no longer exists. Refresh the page." });
  let byEmail: Map<string, string>;
  try { byEmail = await zohoIdsByEmail(deps); }
  catch { throw new HttpError(503, "Could not read the CRM users list just now. Try again in a minute."); }
  return build(deps, [d], byEmail);
}
/** A report row keyed by an allocation rep key or a CRM owner id. */
export function keyInScope(scope: Scope, key: string | null | undefined): boolean {
  return scope.all || (!!key && (scope.repKeys.has(key) || scope.ownerIds.has(key)));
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
export function leadInScope(scope: Scope, ownerId: string | null | undefined, alloc?: (Pick<Assignment, "rep" | "closed"> & { missedBy?: string[] }) | null): boolean {
  if (scope.all) return true;
  if (ownerId && scope.ownerIds.has(ownerId)) return true;
  if (!alloc || alloc.closed) return false;
  if (alloc.rep) return scope.repKeys.has(alloc.rep);
  // In the manager queue because a rep missed it: the department of the rep who missed it last can see and assign it.
  const last = alloc.missedBy?.[alloc.missedBy.length - 1];
  return !!last && scope.repKeys.has(last);
}
export function repInScope(scope: Scope, repKey: string | null | undefined): boolean {
  return scope.all || (!!repKey && scope.repKeys.has(repKey));
}

/** User/role administration (ops_admin only). Roles live in the Sales OS DB (user_roles); OPS_ADMIN_EMAILS env admins are locked. */
import type { FastifyInstance } from "fastify";
import type { RecordRef } from "../../schemas/canonical.js";
import type { AppRole } from "../../store/roles.js";
import { allowedDomains, isEnvAdmin, removedUsers, resolveRole, requireRole, setRemoved } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { user } from "./access.js";
import { loadConfig, saveConfig } from "../../services/allocation.js";
import { randomUUID } from "node:crypto";
import { addDepartment, deleteDepartment, DeptError, placePerson, renameDepartment, type DeptPlace } from "../../core/departments.js";
import { changeDepartments, loadDepartments } from "../../services/departments.js";
import { scopeOf } from "../../services/dept-scope.js";

const ROLES: AppRole[] = ["salesperson", "manager", "ops_admin"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function registerAdmin(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  const admin = { preHandler: requireRole("ops_admin") };
  const store = () => {
    if (!deps.stores.roles) throw new HttpError(501, "role store not configured");
    return deps.stores.roles;
  };

  const envAdmins = () => (deps.env.OPS_ADMIN_EMAILS ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

  async function listUsers() {
    const s = store();
    const [seen, roles, removed] = await Promise.all([s.listSeen(), s.listRoles(), removedUsers(deps)]);
    const emails = new Set<string>([...seen.map((u) => u.email), ...roles.map((r) => r.email), ...envAdmins()].filter((e) => !removed.has(e) || isEnvAdmin(deps, e)));
    const byEmail = new Map(seen.map((u) => [u.email, u]));
    const out = [];
    for (const email of [...emails].sort()) {
      const { role, source } = await resolveRole(deps, email);
      const u = byEmail.get(email);
      out.push({ email, name: u?.name ?? null, role, source, lastSeenAt: u?.lastSeenAt ?? null, locked: isEnvAdmin(deps, email) });
    }
    return out;
  }

  api.get("/admin/users", admin, async () => listUsers());

  /**
   * Departments board (a manager placed in one sees only it: services/dept-scope.ts). GET = the board and everyone on the Users list;
   * changes: add, rename, delete a department, and place a person (head, manager, member, or no department).
   */
  /** For the Department filter on reports: every department's name, and the signed-in manager's own (null = sees all, may pick). */
  api.get("/departments", { preHandler: requireRole("manager", "ops_admin") }, async (req) => {
    const [doc, scope] = await Promise.all([loadDepartments(deps), scopeOf(deps, req)]);
    return { departments: doc.departments.map((d) => ({ id: d.id, name: d.name })), mine: scope.all ? null : { id: scope.departmentId, name: scope.departmentName } };
  });
  const deptFail = (e: unknown): never => {
    if (e instanceof DeptError) throw new HttpError(e.code === "not_found" ? 404 : 400, e.message);
    throw e;
  };
  api.get("/admin/departments", admin, async () => {
    const [doc, people, cfg, zoho, removed] = await Promise.all([loadDepartments(deps), listUsers(), loadConfig(deps), deps.crm.listUsers().catch(() => []), removedUsers(deps)]);
    // Everyone who could own or be given leads: signed-in users, allocation reps and active CRM users (by email), so a rep who
    // never signed in can still be placed. Removed people are left out.
    const out = new Map(people.map((p) => [p.email, { email: p.email, name: p.name, role: p.role }]));
    const allowed = allowedDomains(deps);
    const extra = [...cfg.reps.map((r) => ({ email: r.email, name: r.name })), ...zoho.filter((u) => u.active !== false).map((u) => ({ email: u.email, name: u.name }))];
    for (const x of extra) {
      const email = x.email?.trim().toLowerCase();
      if (!email || out.has(email) || removed.has(email) || !allowed.includes(email.split("@")[1] ?? "")) continue;
      out.set(email, { email, name: x.name ?? null, role: (await resolveRole(deps, email)).role });
    }
    // Someone already on the board stays visible even if they are no longer in any list.
    for (const d of doc.departments) for (const e of [d.head, ...d.managers, ...d.members]) if (e && !out.has(e)) out.set(e, { email: e, name: null, role: (await resolveRole(deps, e)).role });
    return { ...doc, people: [...out.values()].sort((a, b) => (a.name ?? a.email).localeCompare(b.name ?? b.email)) };
  });
  api.post<{ Body: { name?: unknown } }>("/admin/departments", admin, async (req) => {
    const name = String(req.body?.name ?? "");
    const doc = await changeDepartments(deps, (d) => addDepartment(d, randomUUID(), name)).catch(deptFail);
    req.activity = { label: `Added department ${name.trim()}`, details: null };
    return doc;
  });
  api.patch<{ Params: { id: string }; Body: { name?: unknown } }>("/admin/departments/:id", admin, async (req) => {
    const name = String(req.body?.name ?? "");
    const doc = await changeDepartments(deps, (d) => renameDepartment(d, req.params.id, name)).catch(deptFail);
    req.activity = { label: `Renamed a department to ${name.trim()}`, details: null };
    return doc;
  });
  api.delete<{ Params: { id: string } }>("/admin/departments/:id", admin, async (req) => {
    const name = (await loadDepartments(deps)).departments.find((d) => d.id === req.params.id)?.name ?? "a department";
    const doc = await changeDepartments(deps, (d) => deleteDepartment(d, req.params.id)).catch(deptFail);
    req.activity = { label: `Deleted department ${name}`, details: null };
    return doc;
  });
  api.post<{ Body: { email?: unknown; departmentId?: unknown; as?: unknown } }>("/admin/departments/place", admin, async (req) => {
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, "That is not a valid email address.");
    const id = req.body?.departmentId;
    const as = String(req.body?.as ?? "member") as DeptPlace;
    const to = typeof id === "string" && id ? { departmentId: id, as } : null;
    const doc = await changeDepartments(deps, (d) => placePerson(d, email, to)).catch(deptFail);
    const where = to ? `${doc.departments.find((d) => d.id === to.departmentId)?.name ?? "a department"} as ${as}` : "No department";
    req.activity = { label: `Moved ${email} to ${where}`, details: null };
    return doc;
  });

  api.put<{ Params: { email: string }; Body: { role?: unknown } }>("/admin/users/:email", admin, async (req) => {
    const email = decodeURIComponent(req.params.email).trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, "That is not a valid email address.");
    if (!allowedDomains(deps).includes(email.split("@")[1]!)) throw new HttpError(400, "This email's company domain is not allowed to sign in, so this person could never sign in. Ask whoever runs the server to allow it (ALLOWED_EMAIL_DOMAINS).");
    const role = req.body?.role;
    if (typeof role !== "string" || !ROLES.includes(role as AppRole)) throw new HttpError(400, `role must be one of ${ROLES.join(", ")}`);
    if (isEnvAdmin(deps, email)) throw new HttpError(409, "This admin is fixed in the server settings (OPS_ADMIN_EMAILS), so it cannot be changed here.");
    const before = await resolveRole(deps, email);
    if (before.role === "ops_admin" && role !== "ops_admin") {
      const admins = (await listUsers()).filter((u) => u.role === "ops_admin");
      if (admins.length <= 1) throw new HttpError(409, "This is the last admin. Make someone else an admin first, then change this role.");
    }
    const by = user(req).id;
    const row = await store().setRole(email, role as AppRole, by);
    await setRemoved(deps, email, false); // giving a role adds a removed user back
    await deps.stores.audit.append({
      // audit_log.record_type is free text; "user" is outside the CRM RecordType enum on purpose.
      record: { type: "user", id: email } as unknown as RecordRef,
      action: "user_role_changed",
      fields: { role: { before: before.role, after: role } },
      source: "console",
      workflowVersion: deps.env.WORKFLOW_VERSION,
      actorType: "human",
      actorId: by,
      reason: `role set by ${by}`,
    });
    return { email, role: row.role, source: "db" as const, updatedBy: row.updatedBy, updatedAt: row.updatedAt };
  });

  /** Removes a user from the app: gone from the Users list and the Owner filter, and blocked from signing in until given a role again. */
  api.delete<{ Params: { email: string } }>("/admin/users/:email", admin, async (req) => {
    const email = decodeURIComponent(req.params.email).trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, "That is not a valid email address.");
    if (isEnvAdmin(deps, email)) throw new HttpError(409, "This admin is fixed in the server settings (OPS_ADMIN_EMAILS), so it cannot be removed here.");
    const by = user(req).id;
    if (email === by) throw new HttpError(409, "You cannot remove yourself. Ask another admin to do it.");
    const before = await resolveRole(deps, email);
    if (before.role === "ops_admin" && (await listUsers()).filter((u) => u.role === "ops_admin").length <= 1) throw new HttpError(409, "This is the last admin. Make someone else an admin first, then remove this person.");
    await setRemoved(deps, email, true);
    await store().removeUser(email);
    // Take the person out of the lead rotation too (alloc:config is a separate store): on leave, so no new lead waits on someone who cannot sign in.
    try {
      const cfg = await loadConfig(deps);
      let changed = false;
      for (const r of cfg.reps) if (r.email?.toLowerCase() === email && r.status !== "leave") { r.status = "leave"; changed = true; }
      if (changed) await saveConfig(deps, cfg);
    } catch (err) { deps.log.warn({ err, email }, "could not take removed user out of lead allocation"); }
    await deps.stores.audit.append({
      record: { type: "user", id: email } as unknown as RecordRef,
      action: "user_removed",
      fields: { role: { before: before.role, after: null } },
      source: "console",
      workflowVersion: deps.env.WORKFLOW_VERSION,
      actorType: "human",
      actorId: by,
      reason: `removed by ${by}`,
    });
    return { email, removed: true };
  });
}

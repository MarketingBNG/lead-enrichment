/** User/role administration (ops_admin only). Roles live in the Sales OS DB (user_roles); OPS_ADMIN_EMAILS env admins are locked. */
import type { FastifyInstance } from "fastify";
import type { RecordRef } from "../../schemas/canonical.js";
import type { AppRole } from "../../store/roles.js";
import { allowedDomains, isEnvAdmin, removedUsers, resolveRole, requireRole, setRemoved } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { user } from "./access.js";
import { loadConfig, saveConfig } from "../../services/allocation.js";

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

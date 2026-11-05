/** User/role administration (ops_admin only). Roles live in the Sales OS DB (user_roles); OPS_ADMIN_EMAILS env admins are locked. */
import type { FastifyInstance } from "fastify";
import type { RecordRef } from "../../schemas/canonical.js";
import type { AppRole } from "../../store/roles.js";
import { isEnvAdmin, resolveRole, requireRole } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { user } from "./access.js";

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
    const [seen, roles] = await Promise.all([s.listSeen(), s.listRoles()]);
    const emails = new Set<string>([...seen.map((u) => u.email), ...roles.map((r) => r.email), ...envAdmins()]);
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
    if (!EMAIL_RE.test(email)) throw new HttpError(400, "invalid email");
    const role = req.body?.role;
    if (typeof role !== "string" || !ROLES.includes(role as AppRole)) throw new HttpError(400, `role must be one of ${ROLES.join(", ")}`);
    if (isEnvAdmin(deps, email)) throw new HttpError(409, "this admin is set by OPS_ADMIN_EMAILS and cannot be changed here");
    const before = await resolveRole(deps, email);
    if (before.role === "ops_admin" && role !== "ops_admin") {
      const admins = (await listUsers()).filter((u) => u.role === "ops_admin");
      if (admins.length <= 1) throw new HttpError(409, "cannot demote the last admin");
    }
    const by = user(req).id;
    const row = await store().setRole(email, role as AppRole, by);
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
}

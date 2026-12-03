/** User/role administration (ops_admin only). Roles live in the Sales OS DB (user_roles); OPS_ADMIN_EMAILS env admins are locked. */
import type { FastifyInstance } from "fastify";
import type { RecordRef } from "../../schemas/canonical.js";
import type { AppRole } from "../../store/roles.js";
import { allowedDomains, isEnvAdmin, removedUsers, resolveRole, requireRole, setRemoved } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { user } from "./access.js";
import { loadConfig, saveConfig } from "../../services/allocation.js";
import { aiBudgetOf } from "../../research/credit-retry.js";
import { llmKeyDefs } from "../../adapters/llm/keys.js";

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
    if (!EMAIL_RE.test(email)) throw new HttpError(400, "invalid email");
    if (!allowedDomains(deps).includes(email.split("@")[1]!)) throw new HttpError(400, "That email's domain isn't in ALLOWED_EMAIL_DOMAINS, so this person could never sign in");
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
    if (!EMAIL_RE.test(email)) throw new HttpError(400, "invalid email");
    if (isEnvAdmin(deps, email)) throw new HttpError(409, "this admin is set by OPS_ADMIN_EMAILS and cannot be removed here");
    const by = user(req).id;
    if (email === by) throw new HttpError(409, "you cannot remove yourself");
    const before = await resolveRole(deps, email);
    if (before.role === "ops_admin" && (await listUsers()).filter((u) => u.role === "ops_admin").length <= 1) throw new HttpError(409, "cannot remove the last admin");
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

  // ---- Monthly spend limit per AI API key (services/ai-budget.ts). Everyone can see the state and ask for more; only admins decide.
  const budget = () => aiBudgetOf(deps);
  const keyLabels = () => llmKeyDefs(deps.env).map((d) => d.label);
  const auditBudget = (by: string, action: string, label: string, fields: Record<string, { before: unknown; after: unknown }>, reason: string) =>
    deps.stores.audit.append({ record: { type: "system", id: `ai_key:${label}` } as unknown as RecordRef, action, fields, source: "console",
      workflowVersion: deps.env.WORKFLOW_VERSION, actorType: "human", actorId: by, reason }).catch(() => undefined);
  const notifyAdmins = async (msg: string) => {
    try {
      const users = (await deps.crm.listUsers()).filter((u) => u.role === "ops_admin" && u.active !== false);
      for (const u of users) await deps.notifier.notify(u.id, msg, `${deps.env.PUBLIC_BASE_URL}/admin`).catch(() => undefined);
    } catch (err) { deps.log.warn({ err: String(err) }, "ai budget: admin notification failed"); }
  };

  api.get("/ai-budget", async (req) => {
    const u = user(req), isAdmin = u.role === "ops_admin";
    const [keys, all] = await Promise.all([budget().status(keyLabels()), budget().requests()]);
    return {
      keys, reached: keys.length > 0 && keys.every((k) => k.blocked), defaultLimitUsd: deps.config.enrichment.research.keyMonthlyLimitUsd,
      month: deps.clock.now().toISOString().slice(0, 7), canDecide: isAdmin,
      // Admins see every request (newest first); others see their own.
      requests: (isAdmin ? all : all.filter((r) => r.by === u.id)).slice(0, 30),
    };
  });

  api.post<{ Body: { label?: unknown; amountUsd?: unknown; note?: unknown } | undefined }>("/ai-budget/requests", async (req) => {
    const u = user(req);
    const amountUsd = Number(req.body?.amountUsd);
    if (!Number.isFinite(amountUsd) || amountUsd < 1 || amountUsd > 1000) throw new HttpError(400, "invalid", { message: "Ask for an amount between $1 and $1,000" });
    const labels = keyLabels();
    if (!labels.length) throw new HttpError(409, "no_keys", { message: "No AI API key is configured" });
    const status = await budget().status(labels);
    // The key asked for, else the first key that is at its limit, else the first key.
    const label = typeof req.body?.label === "string" && labels.includes(req.body.label) ? req.body.label : (status.find((k) => k.blocked)?.label ?? labels[0]!);
    if ((await budget().requests()).some((r) => r.status === "pending" && r.by === u.id && r.label === label)) throw new HttpError(409, "already_requested", { message: "You already have a request waiting for an admin" });
    const note = typeof req.body?.note === "string" && req.body.note.trim() ? req.body.note.trim().slice(0, 300) : undefined;
    const r = await budget().createRequest({ label, amountUsd, ...(note ? { note } : {}), by: u.id, ...(u.name ? { byName: u.name } : {}) });
    await auditBudget(u.id, "ai_budget_requested", label, { request: { before: null, after: amountUsd } }, `asked for $${amountUsd} more on ${label}${note ? `: ${note}` : ""}`);
    await notifyAdmins(`${u.name ?? u.id} asks for $${amountUsd} more AI spend on key "${label}"${note ? ` (${note})` : ""}. Approve or reject it on the Admin page.`);
    return r;
  });

  api.post<{ Params: { id: string }; Body: { decision?: unknown; amountUsd?: unknown } | undefined }>("/ai-budget/requests/:id/decision", admin, async (req) => {
    const decision = req.body?.decision;
    if (decision !== "approve" && decision !== "reject") throw new HttpError(400, "invalid", { message: "decision must be approve or reject" });
    const amount = req.body?.amountUsd === undefined ? undefined : Number(req.body.amountUsd);
    if (amount !== undefined && (!Number.isFinite(amount) || amount <= 0 || amount > 1000)) throw new HttpError(400, "invalid", { message: "Amount must be between $1 and $1,000" });
    const by = user(req).id;
    const r = await budget().decide(req.params.id, { decision, by, ...(amount !== undefined ? { amountUsd: amount } : {}) });
    if (!r) throw new HttpError(409, "not_pending", { message: "That request was already decided" });
    await auditBudget(by, decision === "approve" ? "ai_budget_approved" : "ai_budget_rejected", r.label, { limitUsd: { before: null, after: r.newLimitUsd ?? null } },
      decision === "approve" ? `approved $${r.amountUsd} more for ${r.byName ?? r.by}; limit is now $${r.newLimitUsd}` : `rejected the request of ${r.byName ?? r.by}`);
    await deps.notifier.notify(r.by, decision === "approve" ? `Your request for more AI spend was approved ($${r.amountUsd} on key "${r.label}").` : `Your request for more AI spend on key "${r.label}" was not approved.`).catch(() => undefined);
    return r;
  });

  api.put<{ Params: { label: string }; Body: { limitUsd?: unknown } | undefined }>("/ai-budget/limits/:label", admin, async (req) => {
    const label = req.params.label;
    if (!keyLabels().includes(label)) throw new HttpError(404, "not_found", { message: "No such API key" });
    const limitUsd = Number(req.body?.limitUsd);
    if (!Number.isFinite(limitUsd) || limitUsd < 0 || limitUsd > 10_000) throw new HttpError(400, "invalid", { message: "Limit must be between $0 and $10,000" });
    const before = await budget().limit(label);
    await budget().setLimit(label, limitUsd);
    await auditBudget(user(req).id, "ai_budget_limit_set", label, { limitUsd: { before, after: limitUsd } }, `monthly limit for ${label} set to $${limitUsd}`);
    return (await budget().status([label]))[0];
  });
}

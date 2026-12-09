/**
 * API keys for other apps, and the log of their calls (ops_admin, in the console only: API keys cannot reach /api/admin/*).
 *   GET  /api/admin/api-keys              every key (never the key itself)
 *   POST /api/admin/api-keys              {name, role, actsAsEmail?, actsForAny?, canSpend?, ratePerMin?, expiresAt?} -> the key, shown once
 *   POST /api/admin/api-keys/:id/revoke   the key stops working at once
 *   DELETE /api/admin/api-keys/:id        the key is deleted (an active one stops working at once); its calls stay in the log
 *   GET  /api/admin/api-log               ?keyId=&actedAs=&status=ok|error|<code>&from=&to=&cursor=&limit=  newest first
 */
import type { FastifyInstance } from "fastify";
import type { RecordRef } from "../../schemas/canonical.js";
import type { AppRole } from "../../store/roles.js";
import { apiLogLimit, type ApiKeyRow, type ApiKeyStore, type ApiLogFilter } from "../../store/api-keys.js";
import { API_KEY_DEFAULT_RATE_PER_MIN, newApiKey } from "../api-key-auth.js";
import { allowedDomains, removedUsers, requireRole } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { user } from "./access.js";

const ROLES: AppRole[] = ["salesperson", "manager", "ops_admin"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_RATE_PER_MIN = 600;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** "2026-12-04" -> start (or end) of that UTC day; a full timestamp as given. Undefined when empty; 400 when not a date. */
function isoParam(v: string | undefined, endOfDay: boolean): string | undefined {
  if (!v) return undefined;
  const s = DATE_ONLY.test(v) ? `${v}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z` : v;
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new HttpError(400, "invalid", { message: `${v} is not a date` });
  return new Date(t).toISOString();
}

export function registerApiKeys(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  const admin = { preHandler: requireRole("ops_admin") };
  const store = (): ApiKeyStore => {
    if (!deps.stores.apiKeys) throw new HttpError(501, "API keys are not enabled on this server");
    return deps.stores.apiKeys;
  };
  const audit = async (key: ApiKeyRow, action: string, by: string, fields: Record<string, { before?: unknown; after?: unknown }>, reason: string) => {
    await deps.stores.audit.append({
      // audit_log.record_type is free text; "api_key" is outside the CRM RecordType enum on purpose.
      record: { type: "api_key", id: key.id } as unknown as RecordRef,
      action, fields, source: "console", workflowVersion: deps.env.WORKFLOW_VERSION, actorType: "human", actorId: by, reason,
    });
  };

  api.get("/admin/api-keys", admin, async () => store().list());

  api.post<{ Body: { name?: unknown; role?: unknown; actsAsEmail?: unknown; actsForAny?: unknown; canSpend?: unknown; ratePerMin?: unknown; expiresAt?: unknown } | undefined }>("/admin/api-keys", admin, async (req, reply) => {
    const b = req.body ?? {};
    const name = typeof b.name === "string" ? b.name.trim() : "";
    if (!name || name.length > 60) throw new HttpError(400, "invalid", { message: "Give the key a name (at most 60 characters), e.g. the app that will use it" });
    const role = b.role;
    if (typeof role !== "string" || !ROLES.includes(role as AppRole)) throw new HttpError(400, "invalid", { message: `role must be one of ${ROLES.join(", ")}` });

    let actsAsEmail: string | null = null;
    if (b.actsAsEmail !== undefined && b.actsAsEmail !== null && b.actsAsEmail !== "") {
      const email = typeof b.actsAsEmail === "string" ? b.actsAsEmail.trim().toLowerCase() : "";
      if (!EMAIL_RE.test(email)) throw new HttpError(400, "invalid", { message: "\"Acts as\" must be the person's email address." });
      if (!allowedDomains(deps).includes(email.split("@")[1]!)) throw new HttpError(400, "invalid", { message: "That email's domain isn't in ALLOWED_EMAIL_DOMAINS" });
      if ((await removedUsers(deps)).has(email)) throw new HttpError(400, "invalid", { message: "That person was removed from Sales OS" });
      actsAsEmail = email;
    }
    if (b.actsForAny !== undefined && typeof b.actsForAny !== "boolean") throw new HttpError(400, "invalid", { message: "actsForAny must be true or false" });
    const actsForAny = b.actsForAny === true;
    if (actsForAny && actsAsEmail) {
      throw new HttpError(400, "invalid", { message: "Choose either one person the key acts as, or 'Can act for any person', not both" });
    }
    if (role === "salesperson" && !actsAsEmail && !actsForAny) {
      throw new HttpError(400, "invalid", { message: "A salesperson key must act as a person (or for any person, named on each call): salespeople only see their own leads" });
    }

    if (b.canSpend !== undefined && typeof b.canSpend !== "boolean") throw new HttpError(400, "invalid", { message: "canSpend must be true or false" });
    const ratePerMin = b.ratePerMin === undefined || b.ratePerMin === null || b.ratePerMin === "" ? API_KEY_DEFAULT_RATE_PER_MIN : Number(b.ratePerMin);
    if (!Number.isInteger(ratePerMin) || ratePerMin < 1 || ratePerMin > MAX_RATE_PER_MIN) {
      throw new HttpError(400, "invalid", { message: `Calls a minute must be a whole number from 1 to ${MAX_RATE_PER_MIN}` });
    }
    let expiresAt: string | null = null;
    if (b.expiresAt !== undefined && b.expiresAt !== null && b.expiresAt !== "") {
      expiresAt = isoParam(typeof b.expiresAt === "string" ? b.expiresAt : "x", true)!;
      if (Date.parse(expiresAt) <= deps.clock.now().getTime()) throw new HttpError(400, "invalid", { message: "The expiry date must be in the future" });
    }

    const by = user(req).id;
    const { key, prefix, hash } = newApiKey();
    const row = await store().create({ name, prefix, hash, role: role as AppRole, actsAsEmail, actsForAny, canSpend: b.canSpend === true, ratePerMin, createdBy: by, expiresAt });
    await audit(row, "api_key_created", by, {
      role: { after: row.role }, canSpend: { after: row.canSpend }, ...(actsAsEmail ? { actsAsEmail: { after: actsAsEmail } } : {}),
      ...(actsForAny ? { actsForAny: { after: true } } : {}),
    }, `API key "${name}" created by ${by}`);
    deps.log.info({ event: "api_key_created", keyId: row.id, prefix, by }, "API key created");
    req.activity = { label: `Created API key ${name}`, recordType: "api_key", recordId: row.id, recordName: name };
    // The only time the key is returned: it is not stored and cannot be shown again.
    return reply.code(201).send({ ...row, key });
  });

  api.post<{ Params: { id: string } }>("/admin/api-keys/:id/revoke", admin, async (req) => {
    const before = await store().get(req.params.id);
    if (!before) throw new HttpError(404, "not_found");
    if (before.revokedAt) {
      req.activity = { label: `Revoke API key ${before.name}: it was already revoked`, recordType: "api_key", recordId: before.id, recordName: before.name };
      return before;
    }
    const row = (await store().revoke(req.params.id))!;
    const by = user(req).id;
    await audit(row, "api_key_revoked", by, { revokedAt: { before: null, after: row.revokedAt } }, `API key "${row.name}" revoked by ${by}`);
    deps.log.info({ event: "api_key_revoked", keyId: row.id, by }, "API key revoked");
    req.activity = { label: `Revoked API key ${row.name}`, recordType: "api_key", recordId: row.id, recordName: row.name };
    return row;
  });

  api.delete<{ Params: { id: string } }>("/admin/api-keys/:id", admin, async (req) => {
    const row = await store().remove(req.params.id);
    if (!row) throw new HttpError(404, "not_found");
    const by = user(req).id;
    const was = row.revokedAt ? "revoked" : row.expiresAt && Date.parse(row.expiresAt) <= deps.clock.now().getTime() ? "expired" : "active";
    await audit(row, "api_key_deleted", by, { deleted: { before: was, after: "deleted" } }, `API key "${row.name}" (${was}) deleted by ${by}`);
    deps.log.info({ event: "api_key_deleted", keyId: row.id, was, by }, "API key deleted");
    req.activity = { label: `Deleted API key ${row.name}${was === "active" ? " (it was still active)" : ""}`, recordType: "api_key", recordId: row.id, recordName: row.name };
    return { ok: true, id: row.id, was };
  });

  api.get<{ Querystring: { keyId?: string; actedAs?: string; status?: string; from?: string; to?: string; cursor?: string; limit?: string } }>("/admin/api-log", admin, async (req) => {
    const q = req.query;
    const f: ApiLogFilter = {};
    if (q.keyId) f.keyId = q.keyId;
    if (q.actedAs?.trim()) f.actedAs = q.actedAs.trim().toLowerCase();
    if (q.status === "ok" || q.status === "error") f.status = q.status;
    else if (q.status) {
      const n = Number(q.status);
      if (!Number.isInteger(n) || n < 100 || n > 599) throw new HttpError(400, "invalid", { message: "status must be ok, error or a status code" });
      f.status = n;
    }
    const from = isoParam(q.from, false), to = isoParam(q.to, true);
    if (from) f.from = from;
    if (to) f.to = to;
    if (q.cursor) {
      const c = Number(q.cursor);
      if (!Number.isInteger(c) || c < 1) throw new HttpError(400, "invalid", { message: "invalid cursor" });
      f.before = c;
    }
    f.limit = apiLogLimit(Number(q.limit));
    const rows = await store().listLog(f);
    const keys = new Map((await store().list()).map((k) => [k.id, k.name]));
    return {
      rows: rows.map((r) => ({ ...r, keyName: r.keyId ? keys.get(r.keyId) ?? null : null })),
      nextCursor: rows.length > 0 && rows.length >= f.limit ? rows[rows.length - 1]!.seq : null,
    };
  });
}

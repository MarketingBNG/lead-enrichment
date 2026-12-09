/** Postgres ApiKeyStore on Prisma. Semantics match store/api-keys.ts. */
import type { Clock, IdGen } from "../../ports/index.js";
import type { AppRole } from "../roles.js";
import { apiLogLimit, type ApiKeyRow, type ApiKeyStore, type ApiLogRow } from "../api-keys.js";
import { iso } from "../shared.js";
import type { Db, Row } from "./pool.js";

const opt = (v: unknown): string | null => (v == null ? null : iso(v as Date));
const toKey = (r: Row): ApiKeyRow => ({
  id: r.id, name: r.name, prefix: r.prefix, role: r.role as AppRole, actsAsEmail: r.acts_as_email ?? null, actsForAny: r.acts_for_any === true, canSpend: r.can_spend,
  ratePerMin: r.rate_per_min, createdBy: r.created_by, createdAt: iso(r.created_at as Date),
  lastUsedAt: opt(r.last_used_at), expiresAt: opt(r.expires_at), revokedAt: opt(r.revoked_at),
});
const toLog = (r: Row): ApiLogRow => ({
  seq: Number(r.seq), keyId: r.key_id ?? null, keyPrefix: r.key_prefix ?? null, method: r.method, route: r.route ?? null, path: r.path,
  status: r.status, ms: r.ms, ip: r.ip ?? null, errorCode: r.error_code ?? null, actedAs: r.acted_as ?? null, at: iso(r.at as Date),
});

export function createPgApiKeyStore(db: Db, clock: Clock, ids: IdGen): ApiKeyStore {
  const now = () => clock.now();
  return {
    async create(k) {
      const r = await db.api_keys.create({
        data: {
          id: ids.next("key"), name: k.name, prefix: k.prefix, hash: k.hash, role: k.role, acts_as_email: k.actsAsEmail, acts_for_any: k.actsForAny, can_spend: k.canSpend,
          rate_per_min: k.ratePerMin, created_by: k.createdBy, created_at: now(), expires_at: k.expiresAt ? new Date(k.expiresAt) : null,
        },
      });
      return toKey(r);
    },
    async byHash(hash) {
      const r = await db.api_keys.findUnique({ where: { hash } });
      return r ? toKey(r) : null;
    },
    async get(id) {
      const r = await db.api_keys.findUnique({ where: { id } });
      return r ? toKey(r) : null;
    },
    async list() {
      return (await db.api_keys.findMany({ orderBy: [{ created_at: "desc" }, { id: "desc" }] })).map(toKey);
    },
    async revoke(id) {
      await db.api_keys.updateMany({ where: { id, revoked_at: null }, data: { revoked_at: now() } });
      const r = await db.api_keys.findUnique({ where: { id } });
      return r ? toKey(r) : null;
    },
    async remove(id) {
      const r = await db.api_keys.findUnique({ where: { id } });
      if (!r) return null;
      await db.api_keys.deleteMany({ where: { id } });
      return toKey(r);
    },
    async touch(id) {
      await db.api_keys.updateMany({ where: { id }, data: { last_used_at: now() } });
    },
    async log(e) {
      await db.api_request_log.create({
        data: {
          key_id: e.keyId, key_prefix: e.keyPrefix, method: e.method, route: e.route, path: e.path, status: e.status, ms: e.ms,
          ip: e.ip, error_code: e.errorCode, acted_as: e.actedAs, at: now(),
        },
      });
    },
    async listLog(f) {
      const status = f.status === "ok" ? { lt: 400 } : f.status === "error" ? { gte: 400 } : typeof f.status === "number" ? f.status : undefined;
      const at = f.from || f.to ? { ...(f.from ? { gte: new Date(f.from) } : {}), ...(f.to ? { lte: new Date(f.to) } : {}) } : undefined;
      const rows = await db.api_request_log.findMany({
        where: {
          ...(f.keyId ? { key_id: f.keyId } : {}),
          ...(f.actedAs ? { acted_as: f.actedAs } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(at ? { at } : {}),
          ...(f.before !== undefined ? { seq: { lt: BigInt(f.before) } } : {}),
        },
        orderBy: { seq: "desc" },
        take: apiLogLimit(f.limit),
      });
      return rows.map(toLog);
    },
    async logGroups(f) {
      if (!f.keyIds.length) return [];
      const rows = await db.api_request_log.groupBy({
        by: ["method", "route", "status", "acted_as"],
        where: { key_id: { in: f.keyIds }, at: { gte: new Date(f.since) } },
        _count: { _all: true }, _max: { at: true },
      });
      return rows.map((r) => ({ method: r.method, route: r.route ?? null, status: r.status, actedAs: r.acted_as ?? null, calls: r._count._all, lastAt: iso(r._max.at as Date) }));
    },
    async purgeLog(before) {
      return (await db.api_request_log.deleteMany({ where: { at: { lt: new Date(before) } } })).count;
    },
  };
}

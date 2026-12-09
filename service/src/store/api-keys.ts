/**
 * API keys for other apps (Apollo/Clay style: one secret key in a header) and the log of every call made with one.
 * Only the sha256 of a key is stored; the key itself is shown once when it is created. Memory implementation + port.
 */
import type { Clock, IdGen } from "../ports/index.js";
import type { AppRole } from "./roles.js";

export interface ApiKeyRow {
  id: string;
  name: string;
  /** First characters of the key (e.g. "sos_live_AbC1234"), shown so people can tell keys apart. */
  prefix: string;
  role: AppRole;
  /** The key sees and acts as this person (their leads, their allocation queue). Null: no person. */
  actsAsEmail: string | null;
  /**
   * The key may act for any person, named per call in the x-act-as header (e.g. a dialer serving every rep, after its own
   * Google sign-in). The call then sees what that person may see, never more than the key's own role.
   */
  actsForAny: boolean;
  /** May call endpoints that spend AI/Apollo/Clay credits or act outside the app (email, Zoho). */
  canSpend: boolean;
  ratePerMin: number;
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}
export type NewApiKey = Pick<ApiKeyRow, "name" | "prefix" | "role" | "actsAsEmail" | "actsForAny" | "canSpend" | "ratePerMin" | "createdBy" | "expiresAt"> & { hash: string };

export interface ApiLogRow {
  /** Increasing number; also the paging cursor. */
  seq: number;
  keyId: string | null;
  /** Prefix of the key sent, for calls with a wrong key (keyId null). */
  keyPrefix: string | null;
  method: string;
  /** Route pattern, e.g. /api/leads/:id. Null when no route matched. */
  route: string | null;
  /** Path without the query string. */
  path: string;
  status: number;
  ms: number;
  ip: string | null;
  errorCode: string | null;
  /** The person the call was made for (x-act-as, or the key's fixed "acts as"). */
  actedAs: string | null;
  at: string;
}
export type NewApiLog = Omit<ApiLogRow, "seq" | "at">;
export interface ApiLogFilter {
  keyId?: string;
  /** Calls made for this person (lowercase email). */
  actedAs?: string;
  /** "ok" (< 400), "error" (>= 400) or one status code. */
  status?: "ok" | "error" | number;
  from?: string;
  to?: string;
  /** Rows with seq below this (the previous page's nextCursor). */
  before?: number;
  limit?: number;
}

/** Calls of some keys counted by route, status and person: a handful of rows however many calls were made. */
export interface ApiLogGroup { method: string; route: string | null; status: number; actedAs: string | null; calls: number; lastAt: string }

export interface ApiKeyStore {
  create(k: NewApiKey): Promise<ApiKeyRow>;
  byHash(hash: string): Promise<ApiKeyRow | null>;
  get(id: string): Promise<ApiKeyRow | null>;
  /** Newest first. */
  list(): Promise<ApiKeyRow[]>;
  /** Sets revokedAt once; returns the row (null when unknown). */
  revoke(id: string): Promise<ApiKeyRow | null>;
  /** Deletes the key (it stops working at once); returns the row it was (null when unknown). Its calls stay in the log. */
  remove(id: string): Promise<ApiKeyRow | null>;
  touch(id: string): Promise<void>;
  log(e: NewApiLog): Promise<void>;
  /** Newest first, at most 500. */
  listLog(f: ApiLogFilter): Promise<ApiLogRow[]>;
  /** Calls made with these keys at or after `since` (ISO), counted by method, route, status and person. */
  logGroups(f: { keyIds: string[]; since: string }): Promise<ApiLogGroup[]>;
  /** Deletes log rows older than `before` (ISO); returns how many. */
  purgeLog(before: string): Promise<number>;
}

export const API_LOG_MAX_PAGE = 500;
export const apiLogLimit = (n: number | undefined): number => Math.min(Math.max(Math.floor(Number(n)) || 100, 1), API_LOG_MAX_PAGE);

/** Shared filter, so the memory store matches the Postgres one. */
export function apiLogMatches(r: ApiLogRow, f: ApiLogFilter): boolean {
  if (f.keyId && r.keyId !== f.keyId) return false;
  if (f.actedAs && r.actedAs !== f.actedAs) return false;
  if (f.status === "ok" && r.status >= 400) return false;
  if (f.status === "error" && r.status < 400) return false;
  if (typeof f.status === "number" && r.status !== f.status) return false;
  if (f.from && r.at < f.from) return false;
  if (f.to && r.at > f.to) return false;
  if (f.before !== undefined && r.seq >= f.before) return false;
  return true;
}

export function createMemoryApiKeyStore(clock: Clock, ids: IdGen): ApiKeyStore {
  const keys = new Map<string, ApiKeyRow & { hash: string }>();
  let logs: ApiLogRow[] = [];
  let seq = 0;
  const now = () => clock.now().toISOString();
  const pub = (k: ApiKeyRow & { hash: string }): ApiKeyRow => { const { hash: _h, ...rest } = k; return { ...rest }; };
  return {
    async create(k) {
      const row = { ...k, id: ids.next("key"), createdAt: now(), lastUsedAt: null, revokedAt: null };
      keys.set(row.id, row);
      return pub(row);
    },
    async byHash(hash) { for (const k of keys.values()) if (k.hash === hash) return pub(k); return null; },
    async get(id) { const k = keys.get(id); return k ? pub(k) : null; },
    async list() { return [...keys.values()].reverse().map(pub); },
    async revoke(id) {
      const k = keys.get(id);
      if (!k) return null;
      k.revokedAt ??= now();
      return pub(k);
    },
    async remove(id) { const k = keys.get(id); if (!k) return null; keys.delete(id); return pub(k); },
    async touch(id) { const k = keys.get(id); if (k) k.lastUsedAt = now(); },
    async log(e) { logs.push({ ...e, seq: ++seq, at: now() }); },
    async listLog(f) { return logs.filter((r) => apiLogMatches(r, f)).reverse().slice(0, apiLogLimit(f.limit)).map((r) => ({ ...r })); },
    async logGroups(f) {
      const out = new Map<string, ApiLogGroup>();
      for (const r of logs) {
        if (!r.keyId || !f.keyIds.includes(r.keyId) || r.at < f.since) continue;
        const k = JSON.stringify([r.method, r.route, r.status, r.actedAs]);
        const g = out.get(k);
        if (g) { g.calls++; if (r.at > g.lastAt) g.lastAt = r.at; } else out.set(k, { method: r.method, route: r.route, status: r.status, actedAs: r.actedAs, calls: 1, lastAt: r.at });
      }
      return [...out.values()];
    },
    async purgeLog(before) { const n = logs.length; logs = logs.filter((r) => r.at >= before); return n - logs.length; },
  };
}

/**
 * API keys for other apps (Apollo/Clay style): `x-api-key: sos_live_...` or `Authorization: Bearer sos_live_...` on any /api route.
 * A key acts with its own role (and, optionally, as one person); the route's usual role and ownership checks then apply.
 * Keys never reach /api/admin/*, are rate limited per minute, and need "can spend" for endpoints that spend credits or act
 * outside the app. Every call made with a key, and every call with a wrong key, is written to the API log (no bodies, no query strings).
 */
import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from "fastify";
import type { Deps } from "../deps.js";
import { isEnvAdmin, removedUsers, requireAuth, resolveZohoUserId } from "./auth.js";

export const API_KEY_PREFIX = "sos_live_";
/** Characters of a key kept in the clear (shown in the console and the log): "sos_live_" + 7. */
export const API_KEY_SHOWN_CHARS = API_KEY_PREFIX.length + 7;
export const API_KEY_DEFAULT_RATE_PER_MIN = 60;
/** last_used_at is written at most this often per key. */
export const API_KEY_TOUCH_MS = 60_000;
export const API_LOG_RETENTION_DAYS = 90;

declare module "fastify" {
  interface FastifyRequest {
    /** Set when the request carried an API key: the key's id (null when the key was wrong) and its shown prefix. */
    apiKey: { id: string | null; prefix: string | null } | null;
    /** The `error` code of an error response, for the API log. */
    apiErrorCode?: string;
  }
}

const hashKey = (key: string): string => createHash("sha256").update(key, "utf8").digest("hex");

/** A new random key, its shown prefix and the hash that is stored. */
export function newApiKey(): { key: string; prefix: string; hash: string } {
  const key = API_KEY_PREFIX + randomBytes(32).toString("base64url");
  return { key, prefix: key.slice(0, API_KEY_SHOWN_CHARS), hash: hashKey(key) };
}

/** The key a request carries (x-api-key, or Authorization: Bearer), if any. */
export function apiKeyFrom(req: FastifyRequest): string | undefined {
  const h = req.headers["x-api-key"];
  if (typeof h === "string" && h.trim()) return h.trim();
  const a = req.headers.authorization;
  const m = typeof a === "string" ? /^Bearer\s+(\S+)\s*$/i.exec(a) : null;
  return m?.[1];
}

type Body = Record<string, unknown>;
const bodyOf = (req: FastifyRequest): Body => (req.body && typeof req.body === "object" ? req.body as Body : {});

/**
 * Endpoints a key may call only with "can spend": they spend AI, Apollo or Clay credits, or act outside the app
 * (send an approved email, write the Zoho owner, replay an event). `free` marks the free form of the same call.
 */
export const SPEND_ROUTES: ReadonlyArray<{ method: string; url: string; free?: (req: FastifyRequest) => boolean }> = [
  { method: "POST", url: "/api/leads/:id/research" },
  { method: "POST", url: "/api/leads/:id/enrich" },
  { method: "POST", url: "/api/leads/:id/contacts/reveal" },
  { method: "POST", url: "/api/leads/bulk" },
  { method: "POST", url: "/api/research/rerun", free: (req) => bodyOf(req).dryRun === true },
  { method: "POST", url: "/api/research/recheck", free: (req) => bodyOf(req).noEnrich === true && bodyOf(req).factCheck !== true },
  // Pausing stops spend (free for any manager key); resuming switches paid research back on.
  { method: "POST", url: "/api/research/pause", free: (req) => bodyOf(req).paused === true },
  { method: "POST", url: "/api/enrichment/enrich-ready" },
  // A brief is written by the AI when none is saved (or on ?refresh=1).
  { method: "GET", url: "/api/briefs/:type/:id" },
  // Approving an outreach draft can send the email.
  { method: "POST", url: "/api/reviews/:id/approve" },
  { method: "POST", url: "/api/allocation/lead/:id/zoho-owner" },
  { method: "POST", url: "/api/leads/:id/status" },
  { method: "POST", url: "/api/ops/dead-letters/:id/replay" },
];

export function needsSpend(req: FastifyRequest): boolean {
  const url = req.routeOptions.url;
  const r = SPEND_ROUTES.find((x) => x.method === req.method && x.url === url);
  return !!r && !(r.free?.(req) ?? false);
}

/** Token bucket per key (one service instance): ratePerMin calls a minute, refilled continuously. Per Deps so tests stay apart. */
const buckets = new WeakMap<Deps, Map<string, { tokens: number; at: number }>>();
/** 0 when the call may go ahead; otherwise ms until the next call is allowed. */
export function takeToken(deps: Deps, keyId: string, ratePerMin: number): number {
  let m = buckets.get(deps);
  if (!m) { m = new Map(); buckets.set(deps, m); }
  const now = deps.clock.now().getTime();
  const perMs = ratePerMin / 60_000;
  const b = m.get(keyId) ?? { tokens: ratePerMin, at: now };
  b.tokens = Math.min(ratePerMin, b.tokens + (now - b.at) * perMs);
  b.at = now;
  m.set(keyId, b);
  if (b.tokens >= 1) { b.tokens -= 1; return 0; }
  return Math.ceil((1 - b.tokens) / perMs);
}

const lastTouch = new WeakMap<Deps, Map<string, number>>();
async function touchKey(deps: Deps, keyId: string): Promise<void> {
  let m = lastTouch.get(deps);
  if (!m) { m = new Map(); lastTouch.set(deps, m); }
  const now = deps.clock.now().getTime();
  const prev = m.get(keyId);
  if (prev !== undefined && now - prev < API_KEY_TOUCH_MS) return;
  m.set(keyId, now);
  await deps.stores.apiKeys?.touch(keyId);
}

/** Authenticates a request that carries an API key. Sends the error reply itself; on success sets req.user. */
async function authenticateKey(deps: Deps, req: FastifyRequest, reply: FastifyReply, key: string): Promise<unknown> {
  req.apiKey = { id: null, prefix: key.startsWith(API_KEY_PREFIX) ? key.slice(0, API_KEY_SHOWN_CHARS) : null };
  const store = deps.stores.apiKeys;
  if (!store) return reply.code(401).send({ error: "unauthorized", message: "API keys are not enabled" });
  const row = await store.byHash(hashKey(key));
  if (!row) return reply.code(401).send({ error: "unauthorized", message: "Invalid API key" });
  req.apiKey = { id: row.id, prefix: row.prefix };
  if (row.revokedAt) return reply.code(401).send({ error: "unauthorized", message: "This API key was revoked" });
  if (row.expiresAt && Date.parse(row.expiresAt) <= deps.clock.now().getTime()) return reply.code(401).send({ error: "unauthorized", message: "This API key has expired" });

  const wait = takeToken(deps, row.id, row.ratePerMin);
  if (wait > 0) {
    reply.header("retry-after", String(Math.max(1, Math.ceil(wait / 1000))));
    return reply.code(429).send({ error: "rate_limited", message: `This key may make ${row.ratePerMin} calls a minute` });
  }
  if ((req.routeOptions.url ?? "").startsWith("/api/admin/")) {
    return reply.code(403).send({ error: "forbidden", message: "API keys cannot use admin endpoints" });
  }

  let zohoUserId: string | undefined;
  if (row.actsAsEmail) {
    if (!isEnvAdmin(deps, row.actsAsEmail)) {
      let removed: boolean;
      try { removed = (await removedUsers(deps)).has(row.actsAsEmail); } catch (err) {
        deps.log.error({ event: "removed_users_read_failed", err: err instanceof Error ? err.message : String(err) }, "could not read the removed-users list; refusing the API key");
        return reply.code(503).send({ error: "unavailable", message: "Could not check access right now. Try again in a moment." });
      }
      if (removed) return reply.code(403).send({ error: "forbidden", message: "The person this key acts as was removed from Sales OS" });
    }
    zohoUserId = await resolveZohoUserId(deps, row.actsAsEmail);
  }
  req.user = {
    id: `api:${row.id}`, name: `API: ${row.name}`, role: row.role,
    ...(row.actsAsEmail ? { email: row.actsAsEmail } : {}), ...(zohoUserId ? { zohoUserId } : {}),
  };

  if (!row.canSpend && needsSpend(req)) {
    return reply.code(403).send({ error: "spend_not_allowed", message: "This endpoint spends credits or acts outside the app. Turn on 'Can spend' for this API key." });
  }
  try { await touchKey(deps, row.id); } catch (err) {
    deps.log.warn({ event: "api_key_touch_failed", err: err instanceof Error ? err.message : String(err) }, "could not record API key use");
  }
  return undefined;
}

/**
 * preHandler for /api: the console's signed headers win (requireAuth); otherwise an API key, if one is sent;
 * otherwise requireAuth again (dev cookie outside production, or 401).
 */
export function requireAuthOrApiKey(deps: Deps): preHandlerHookHandler {
  const person = requireAuth(deps);
  return async function (this: unknown, req: FastifyRequest, reply: FastifyReply) {
    const signed = !!(req.headers["x-user-email"] || req.headers["x-auth-ts"] || req.headers["x-auth-sig"]);
    const key = signed ? undefined : apiKeyFrom(req);
    if (key === undefined) return (person as unknown as (r: FastifyRequest, p: FastifyReply) => Promise<unknown>).call(this, req, reply);
    return authenticateKey(deps, req, reply, key);
  };
}

/** onSend: keeps the `error` code of an error response that belongs in the API log. */
export function captureErrorCode(req: FastifyRequest, reply: FastifyReply, payload: unknown): void {
  if (!req.apiKey || reply.statusCode < 400 || typeof payload !== "string") return;
  try {
    const e = (JSON.parse(payload) as { error?: unknown }).error;
    if (typeof e === "string" && e) req.apiErrorCode = e.slice(0, 60);
  } catch { /* not JSON */ }
}

/** onResponse: one API log row per call that carried a key. Best effort: a failed write is only logged. */
export async function logApiCall(deps: Deps, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const k = req.apiKey;
  const store = deps.stores.apiKeys;
  if (!k || !store) return;
  try {
    await store.log({
      keyId: k.id, keyPrefix: k.prefix, method: req.method, route: req.routeOptions.url ?? null,
      path: req.url.split("?")[0]!.slice(0, 500), status: reply.statusCode, ms: Math.round(reply.elapsedTime),
      ip: req.ip ?? null, errorCode: req.apiErrorCode ?? null,
    });
  } catch (err) {
    deps.log.warn({ event: "api_log_write_failed", err: err instanceof Error ? err.message : String(err) }, "could not write the API log");
  }
}

/** Daily job: deletes API log rows older than API_LOG_RETENTION_DAYS. */
export async function purgeApiLog(deps: Deps): Promise<{ deleted: number }> {
  const store = deps.stores.apiKeys;
  if (!store) return { deleted: 0 };
  const before = new Date(deps.clock.now().getTime() - API_LOG_RETENTION_DAYS * 86_400_000).toISOString();
  return { deleted: await store.purgeLog(before) };
}

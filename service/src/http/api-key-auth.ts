/**
 * API keys for other apps (Apollo/Clay style): `x-api-key: sos_live_...` or `Authorization: Bearer sos_live_...` on any /api route.
 * A key acts with its own role (and, optionally, as one person); the route's usual role and ownership checks then apply.
 * A key with "acts for any" names the person per call in the x-act-as header (a dialer serving every rep after its own
 * Google sign-in): the call sees what that person may see, never more than the key's own role.
 * Keys never reach /api/admin/*, are rate limited per minute (a key that acts for anyone gives each person their own limit), and need "can spend" for endpoints that spend credits or act
 * outside the app. Every call made with a key, and every call with a wrong key, is written to the API log (no bodies, no query strings).
 */
import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from "fastify";
import type { Deps } from "../deps.js";
import type { AppRole } from "../store/roles.js";
import type { ApiKeyRow } from "../store/api-keys.js";
import { allowedDomains, isEnvAdmin, removedUsers, requireAuth, resolveRole, resolveZohoUserId } from "./auth.js";

export const API_KEY_PREFIX = "sos_live_";
/** Characters of a key kept in the clear (shown in the console and the log): "sos_live_" + 7. */
export const API_KEY_SHOWN_CHARS = API_KEY_PREFIX.length + 7;
export const API_KEY_DEFAULT_RATE_PER_MIN = 60;
/** A key that acts for anyone: the whole key may make this many times its per-person calls a minute. */
export const API_KEY_TEAM_FACTOR = 20;
/** last_used_at is written at most this often per key. */
export const API_KEY_TOUCH_MS = 60_000;
export const API_LOG_RETENTION_DAYS = 90;
/** Endpoints for the calling app itself, not for a person: a key that acts for anyone calls them without x-act-as. */
export const APP_ROUTES = new Set(["/api/dialer-link"]);
/** Header naming the person a call is for (keys with "acts for any" only). */
export const ACT_AS_HEADER = "x-act-as";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLE_RANK: Record<AppRole, number> = { salesperson: 0, manager: 1, ops_admin: 2 };
/** The lower of two roles: a person's own role, capped at the key's. */
export const lowerRole = (a: AppRole, b: AppRole): AppRole => (ROLE_RANK[a] <= ROLE_RANK[b] ? a : b);

declare module "fastify" {
  interface FastifyRequest {
    /**
     * Set when the request carried an API key: the key's id (null when the key was wrong), its shown prefix and the person
     * the call was made for (x-act-as, or the key's fixed acts-as email).
     */
    apiKey: { id: string | null; prefix: string | null; actedAs?: string | null } | null;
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
  // Turning Zoho owner sync on writes Zoho owners from then on; turning it off is free.
  { method: "POST", url: "/api/allocation/zoho-owner-sync", free: (req) => bodyOf(req).on === false },
  { method: "POST", url: "/api/leads/:id/status" },
  { method: "POST", url: "/api/ops/dead-letters/:id/replay" },
];

export function needsSpend(req: FastifyRequest): boolean {
  const url = req.routeOptions.url;
  const r = SPEND_ROUTES.find((x) => x.method === req.method && x.url === url);
  return !!r && !(r.free?.(req) ?? false);
}

/** Token bucket per key (one service instance): ratePerMin calls a minute, refilled continuously. Per Deps so tests stay apart. */
const buckets = new WeakMap<Deps, { m: Map<string, { tokens: number; at: number }>; sweptAt: number }>();
/** 0 when the call may go ahead; otherwise ms until the next call is allowed. */
export function takeToken(deps: Deps, keyId: string, ratePerMin: number): number {
  let s = buckets.get(deps);
  if (!s) { s = { m: new Map(), sweptAt: 0 }; buckets.set(deps, s); }
  const m = s.m;
  const now = deps.clock.now().getTime();
  const perMs = ratePerMin / 60_000;
  // Each person a key acts for has a bucket of their own. One idle for a minute is full again, so dropping it changes nothing: this keeps the
  // map small (swept at most every 10 s, so a flood of made-up names costs one pass, not one per call).
  if (m.size > 2000 && now - s.sweptAt >= 10_000) { s.sweptAt = now; for (const [k, v] of m) if (now - v.at >= 60_000) m.delete(k); }
  const b = m.get(keyId) ?? { tokens: ratePerMin, at: now };
  b.tokens = Math.min(ratePerMin, b.tokens + (now - b.at) * perMs);
  b.at = now;
  m.set(keyId, b);
  if (b.tokens >= 1) { b.tokens -= 1; return 0; }
  return Math.ceil((1 - b.tokens) / perMs);
}
/** Gives back the token a call took (the call was refused by a second limit after this one let it through). */
function refundToken(deps: Deps, keyId: string, ratePerMin: number): void {
  const b = buckets.get(deps)?.m.get(keyId);
  if (b) b.tokens = Math.min(ratePerMin, b.tokens + 1);
}

/**
 * The calls-a-minute limit for one call; 0 when it may go ahead, otherwise ms until it may. A key that acts for anyone and names the
 * person gives that person a bucket of their own, and the whole key has a ceiling (its own bucket, never the one used by calls that name
 * nobody). The person is checked first: a call refused for being too busy never uses up the ceiling, so one looping app cannot starve the
 * others; a call the ceiling refuses gives the person's token back.
 */
function rateWait(deps: Deps, row: ApiKeyRow, person: string | null | undefined): { wait: number; limit: "person" | "key" } {
  if (typeof person !== "string") return { wait: takeToken(deps, row.id, row.ratePerMin), limit: "key" };
  const mine = `${row.id}:${person}`;
  const wait = takeToken(deps, mine, row.ratePerMin);
  if (wait > 0) return { wait, limit: "person" };
  const ceiling = takeToken(deps, `${row.id}:*`, row.ratePerMin * API_KEY_TEAM_FACTOR);
  if (ceiling > 0) refundToken(deps, mine, row.ratePerMin);
  return { wait: ceiling, limit: "key" };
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

/**
 * Looks up the key and checks it is live and within its calls a minute. On failure sends the error reply itself and
 * returns null; otherwise returns the key's row. Sets req.apiKey so the call is logged either way.
 * `rateLimit: false` (the dialer webhook): the call neither counts toward nor is refused by the calls-a-minute limit, so a
 * busy team's API calls can never make Sales OS drop a call log (the secret path has no limit either).
 */
export async function checkApiKey(deps: Deps, req: FastifyRequest, reply: FastifyReply, key: string, opts: { rateLimit?: boolean } = {}): Promise<ApiKeyRow | null> {
  req.apiKey = { id: null, prefix: key.startsWith(API_KEY_PREFIX) ? key.slice(0, API_KEY_SHOWN_CHARS) : null };
  // Not awaited: a reply is thenable (it settles once the response is sent), and the caller only returns after this.
  const fail = (code: number, body: Record<string, string>): null => { void reply.code(code).send(body); return null; };
  const store = deps.stores.apiKeys;
  if (!store) return fail(401, { error: "unauthorized", message: "API keys are not enabled" });
  const row = await store.byHash(hashKey(key));
  if (!row) return fail(401, { error: "unauthorized", message: "Invalid API key" });
  // Who the call is for, when the key names a person per call: so a refused call (rate limit) is logged for that person too.
  const asked = row.actsForAny ? actAsFrom(req) : undefined;
  req.apiKey = { id: row.id, prefix: row.prefix, ...(typeof asked === "string" ? { actedAs: asked } : {}) };
  if (row.revokedAt) return fail(401, { error: "unauthorized", message: "This API key was revoked" });
  if (row.expiresAt && Date.parse(row.expiresAt) <= deps.clock.now().getTime()) return fail(401, { error: "unauthorized", message: "This API key has expired" });
  // A key that acts for anyone (a dialer serving every rep) limits each person apart (see rateWait). Any other key has one limit for the whole key.
  // Error "rate_limited" (unchanged for older callers); "limit" says which limit refused: "person" (only this person is too busy: a dialer
  // skips just them) or "key" (the whole key, or a key that names nobody). Retry-After says when to try again, in seconds.
  const { wait, limit } = opts.rateLimit === false ? { wait: 0, limit: "key" as const } : rateWait(deps, row, asked);
  if (wait > 0) {
    reply.header("retry-after", String(Math.max(1, Math.ceil(wait / 1000))));
    return fail(429, limit === "person"
      ? { error: "rate_limited", limit: "person", message: `This key may make ${row.ratePerMin} calls a minute for each person` }
      : { error: "rate_limited", limit: "key", message: typeof asked === "string" ? `This key may make ${row.ratePerMin * API_KEY_TEAM_FACTOR} calls a minute for everyone together` : `This key may make ${row.ratePerMin} calls a minute` });
  }
  try { await touchKey(deps, row.id); } catch (err) {
    deps.log.warn({ event: "api_key_touch_failed", err: err instanceof Error ? err.message : String(err) }, "could not record API key use");
  }
  return row;
}

/** The x-act-as header: undefined when absent, null when present but not one usable email. */
function actAsFrom(req: FastifyRequest): string | null | undefined {
  const h = req.headers[ACT_AS_HEADER];
  if (h === undefined) return undefined;
  if (typeof h !== "string") return null;
  const email = h.trim().toLowerCase();
  return EMAIL_RE.test(email) ? email : null;
}

/** Authenticates a request that carries an API key. Sends the error reply itself; on success sets req.user. */
async function authenticateKey(deps: Deps, req: FastifyRequest, reply: FastifyReply, key: string): Promise<unknown> {
  const row = await checkApiKey(deps, req, reply, key);
  if (!row) return reply;
  if ((req.routeOptions.url ?? "").startsWith("/api/admin/")) {
    return reply.code(403).send({ error: "forbidden", message: "API keys cannot use admin endpoints" });
  }

  // The person the call is for: named per call (x-act-as, keys that act for anyone) or fixed on the key.
  const actAs = actAsFrom(req);
  if (actAs !== undefined && !row.actsForAny) {
    return reply.code(403).send({ error: "act_as_not_allowed", message: `This API key cannot act for other people. Leave out ${ACT_AS_HEADER}, or use a key with 'Can act for any person'.` });
  }
  if (actAs === null) return reply.code(400).send({ error: "invalid_act_as", message: `${ACT_AS_HEADER} must be one email address` });
  // The app's own settings (e.g. a dialer setting its Dialer link) are not done for a person: no x-act-as there.
  const appRoute = APP_ROUTES.has(req.routeOptions.url ?? "");
  if (appRoute && actAs !== undefined) return reply.code(400).send({ error: "invalid_act_as", message: `Leave out ${ACT_AS_HEADER} on this endpoint` });
  if (actAs === undefined && row.actsForAny && row.role === "salesperson" && !appRoute) {
    return reply.code(400).send({ error: "act_as_required", message: `Send ${ACT_AS_HEADER} with the email of the person this call is for` });
  }
  const person = actAs ?? row.actsAsEmail;
  req.apiKey = { id: row.id, prefix: row.prefix, actedAs: person };
  if (actAs && !allowedDomains(deps).includes(actAs.split("@")[1]!)) {
    return reply.code(403).send({ error: "forbidden", message: `${actAs}: that email's domain isn't allowed in Sales OS` });
  }

  let zohoUserId: string | undefined;
  let role = row.role;
  if (person) {
    if (!isEnvAdmin(deps, person)) {
      let removed: boolean;
      try { removed = (await removedUsers(deps)).has(person); } catch (err) {
        deps.log.error({ event: "removed_users_read_failed", err: err instanceof Error ? err.message : String(err) }, "could not read the removed-users list; refusing the API key");
        return reply.code(503).send({ error: "unavailable", message: "Could not check access right now. Try again in a moment." });
      }
      if (removed) {
        return reply.code(403).send({ error: "forbidden", message: actAs ? `${actAs} was removed from Sales OS` : "The person this key acts as was removed from Sales OS" });
      }
    }
    zohoUserId = await resolveZohoUserId(deps, person);
    // A call for a named person gets that person's own role, never more than the key's.
    if (actAs) role = lowerRole(row.role, (await resolveRole(deps, actAs)).role);
  }
  req.user = {
    // A call for a named person gets its own id, so per-person caps, snoozes and "by" fields never mix two people on one key.
    id: actAs ? `api:${row.id}:${actAs}` : `api:${row.id}`, name: actAs ? `${actAs} via API: ${row.name}` : `API: ${row.name}`, role,
    ...(person ? { email: person } : {}), ...(zohoUserId ? { zohoUserId } : {}),
  };

  if (!row.canSpend && needsSpend(req)) {
    return reply.code(403).send({ error: "spend_not_allowed", message: "This endpoint spends credits or acts outside the app. Turn on 'Can spend' for this API key." });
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
      ip: req.ip ?? null, errorCode: req.apiErrorCode ?? null, actedAs: k.actedAs ?? null,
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

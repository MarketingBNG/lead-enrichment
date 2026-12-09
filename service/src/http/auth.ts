/** Next-proxy header auth, dev login (non-production), logout, /api/me and the role gate. */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from "fastify";
import type { Deps } from "../deps.js";
import type { CrmUser } from "../schemas/canonical.js";
import { CRM_LABEL } from "../config/schema.js";
import { clearSession, readSession, setSession, type Role } from "./session.js";
import { HttpError } from "./types.js";

/** Max clock skew accepted for x-auth-ts (ms). */
export const PROXY_AUTH_MAX_SKEW_MS = 60_000;

/** HMAC-SHA256(secret, `${email}.${name}.${ts}`) as hex, the value the console proxy sends in x-auth-sig. */
export function signProxyAuth(secret: string, email: string, name: string, ts: string): string {
  return createHmac("sha256", secret).update(`${email}.${name}.${ts}`).digest("hex");
}

/** Zoho owner-id lookup cache (best effort, only for "own records" filtering). */
export const ZOHO_USER_CACHE_TTL_MS = 10 * 60_000;
const zohoCache = new WeakMap<Deps, { at: number; byEmail: Map<string, string> }>();

export async function resolveZohoUserId(deps: Deps, email: string): Promise<string | undefined> {
  const now = deps.clock.now().getTime();
  let c = zohoCache.get(deps);
  if (!c || now - c.at > ZOHO_USER_CACHE_TTL_MS) {
    try {
      const users = await deps.crm.listUsers();
      const byEmail = new Map<string, string>();
      for (const u of users) if (u.active !== false && u.email) byEmail.set(u.email.trim().toLowerCase(), u.id);
      c = { at: now, byEmail };
      zohoCache.set(deps, c);
    } catch (err) {
      deps.log.warn({ event: "zoho_user_lookup_failed", err: err instanceof Error ? err.message : String(err) }, "CRM user lookup failed; continuing without zohoUserId");
      // Serve the stale cache (if any) and back off ~30s so a Zoho blip neither drops zohoUserId nor is retried on every request.
      c = { at: now - ZOHO_USER_CACHE_TTL_MS + 30_000, byEmail: c?.byEmail ?? new Map() };
      zohoCache.set(deps, c);
    }
  }
  const id = c.byEmail.get(email);
  if (!id && c.byEmail.size > 0 && !warnedUnlinked.has(email)) {
    warnedUnlinked.add(email);
    deps.log.warn({ event: "user_not_linked_to_zoho", email }, "signed-in user matches no active Zoho user; they will see no leads");
  }
  return id;
}
const warnedUnlinked = new Set<string>();

const csv = (v: string | undefined): string[] => (v ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

/** Allowed sign-in domains from env ALLOWED_EMAIL_DOMAINS (comma-separated). Empty = nobody. */
export function allowedDomains(deps: Deps): string[] {
  return csv(deps.env.ALLOWED_EMAIL_DOMAINS).map((d) => d.replace(/^@/, ""));
}

export type RoleSource = "env" | "db" | "default";

/** True for OPS_ADMIN_EMAILS (env): the bootstrap admins, always ops_admin and not editable in the console. */
export function isEnvAdmin(deps: Deps, email: string): boolean {
  return csv(deps.env.OPS_ADMIN_EMAILS).includes(email);
}

/**
 * Role for a lowercase email: (1) OPS_ADMIN_EMAILS env -> ops_admin; (2) user_roles in the DB;
 * (3) MANAGER_EMAILS env -> manager; (4) config/users.yaml defaultRole (salesperson).
 */
/** Emails removed from the app by an admin (kv list); they cannot sign in until given a role again. */
export const REMOVED_USERS_KEY = "users:removed";
export async function removedUsers(deps: Pick<Deps, "stores">): Promise<Set<string>> {
  // Only a missing value means "nobody removed". A failed read or a corrupt value throws, so callers fail closed.
  const raw = await deps.stores.kv.get(REMOVED_USERS_KEY);
  if (raw == null) return new Set();
  const list: unknown = JSON.parse(raw);
  if (!Array.isArray(list) || list.some((x) => typeof x !== "string")) throw new Error("removed-users list is corrupt");
  return new Set(list as string[]);
}
export async function setRemoved(deps: Pick<Deps, "stores">, email: string, removed: boolean): Promise<void> {
  const s = await removedUsers(deps);
  if (removed) s.add(email); else s.delete(email);
  await deps.stores.kv.set(REMOVED_USERS_KEY, JSON.stringify([...s].sort()));
}

export async function resolveRole(deps: Deps, email: string): Promise<{ role: Role; source: RoleSource }> {
  if (isEnvAdmin(deps, email)) return { role: "ops_admin", source: "env" };
  const row = await deps.stores.roles?.getRole(email);
  if (row) return { role: row.role, source: "db" };
  if (csv(deps.env.MANAGER_EMAILS).includes(email)) return { role: "manager", source: "env" };
  return { role: deps.config.users.defaultRole, source: "default" };
}

/** Throttled users-seen upsert (at most once per 5 min per email per process). Best effort. */
const SEEN_THROTTLE_MS = 5 * 60_000;
const lastTouch = new WeakMap<Deps, Map<string, number>>();
async function touchSeen(deps: Deps, email: string, name: string): Promise<void> {
  const store = deps.stores.roles;
  if (!store) return;
  let m = lastTouch.get(deps);
  if (!m) { m = new Map(); lastTouch.set(deps, m); }
  const now = deps.clock.now().getTime();
  const prev = m.get(email);
  if (prev !== undefined && now - prev < SEEN_THROTTLE_MS) return;
  m.set(email, now);
  try { await store.touchSeen(email, name); } catch (err) {
    deps.log.warn({ event: "users_seen_failed", err: err instanceof Error ? err.message : String(err) }, "could not record users-seen");
  }
}

function header(req: FastifyRequest, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === "string" && v ? v : undefined;
}

/**
 * preHandler. With x-user-email/x-auth-ts/x-auth-sig (set by the Next.js console proxy): verify the HMAC
 * and timestamp, then allow any email whose domain is allowed (403 otherwise); role comes from config/users.yaml
 * and Zoho is consulted only (best effort) for the owner id. Otherwise, outside production only,
 * fall back to the HMAC session cookie (dev-login). 401 when neither authenticates.
 */
export function requireAuth(deps: Deps): preHandlerHookHandler {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const email = header(req, "x-user-email"), name = header(req, "x-user-name") ?? "", ts = header(req, "x-auth-ts"), sig = header(req, "x-auth-sig");
    if (email || ts || sig) {
      const secret = deps.env.SERVICE_SHARED_SECRET;
      if (!email || !ts || !sig || !secret) return reply.code(401).send({ error: "unauthorized" });
      const tsNum = Number(ts);
      if (!Number.isFinite(tsNum) || Math.abs(deps.clock.now().getTime() - tsNum) > PROXY_AUTH_MAX_SKEW_MS) {
        return reply.code(401).send({ error: "unauthorized", message: "stale auth timestamp" });
      }
      const expected = Buffer.from(signProxyAuth(secret, email, name, ts), "utf8");
      const given = Buffer.from(sig, "utf8");
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reply.code(401).send({ error: "unauthorized" });
      const id = email.trim().toLowerCase();
      const domain = id.split("@")[1];
      if (!domain || !allowedDomains(deps).includes(domain)) {
        deps.log.warn({ event: "login_denied" }, "email domain not allowed");
        return reply.code(403).send({ error: "forbidden", message: "Your Google account's domain isn't allowed" });
      }
      let removed = false;
      if (!isEnvAdmin(deps, id)) {
        try { removed = (await removedUsers(deps)).has(id); } catch (err) {
          deps.log.error({ event: "removed_users_read_failed", err: err instanceof Error ? err.message : String(err) }, "could not read the removed-users list; denying sign-in");
          return reply.code(503).send({ error: "unavailable", message: "Could not check your access right now. Try again in a moment." });
        }
      }
      if (removed) {
        return reply.code(403).send({ error: "forbidden", message: "Your access to Sales OS was removed. Ask an admin to add you back." });
      }
      const zohoUserId = await resolveZohoUserId(deps, id);
      const { role } = await resolveRole(deps, id);
      if (deps.env.ADMIN_ONLY_ACCESS && role !== "ops_admin" && !csv(deps.env.ADMIN_ONLY_ALLOW_EMAILS).includes(id)) {
        deps.log.warn({ event: "login_denied_admin_only" }, "sign-in limited to admins");
        return reply.code(403).send({ error: "forbidden", message: "Sales OS is open to admins only for now." });
      }
      await touchSeen(deps, id, name || id);
      req.user = { id, email: id, name: name || id, role, ...(zohoUserId ? { zohoUserId } : {}) };
      return;
    }
    if (!devLoginEnabled(deps.env)) return reply.code(401).send({ error: "unauthorized" });
    const s = readSession(req, deps.env, deps.clock.now());
    if (!s) return reply.code(401).send({ error: "unauthorized" });
    req.user = { id: s.userId, role: s.role };
  };
}

/** Dev-login and the session-cookie fallback: only with ENABLE_DEV_LOGIN=true and never in production. */
export function devLoginEnabled(env: Deps["env"]): boolean {
  return env.ENABLE_DEV_LOGIN === true && env.NODE_ENV !== "production";
}

/** preHandler: 403 unless the session role is one of `roles`. Use after requireAuth. */
export function requireRole(...roles: Role[]): preHandlerHookHandler {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "unauthorized" });
    if (!roles.includes(req.user.role)) return reply.code(403).send({ error: "forbidden" });
  };
}

async function findUser(deps: Deps, pred: (u: CrmUser) => boolean): Promise<CrmUser | undefined> {
  const users = await deps.crm.listUsers();
  return users.find((u) => u.active !== false && pred(u));
}

export function registerAuth(app: FastifyInstance, deps: Deps): void {
  const { env } = deps;

  /** Public: lets the console decide whether to show the dev-login form. */
  app.get("/auth/config", async () => ({ devLogin: devLoginEnabled(env) }));

  app.post("/auth/logout", async (_req, reply) => {
    clearSession(reply, env);
    return { ok: true };
  });

  app.post<{ Body: { userId?: unknown } }>("/auth/dev-login", async (req, reply) => {
    if (!devLoginEnabled(env)) return reply.code(404).send({ error: "not_found" });
    const userId = req.body?.userId;
    if (typeof userId !== "string" || !userId) throw new HttpError(400, "userId is required");
    const user = await findUser(deps, (u) => u.id === userId);
    if (!user) return reply.code(403).send({ error: "forbidden", message: "Unknown or inactive user" });
    setSession(reply, env, deps.clock.now(), user);
    return { id: user.id, email: user.email, name: user.name, role: user.role, zohoUserId: null };
  });
}

/** GET /api/me (registered inside the authenticated /api scope). */
/** Zoho CRM web address for the data centre in ZOHO_API_DOMAIN (zohoapis.in -> https://crm.zoho.in). Null for sandbox or unknown. */
export function zohoCrmBase(apiDomain: string | undefined): string | null {
  try {
    const host = new URL(apiDomain ?? "").hostname.toLowerCase();
    const m = /^(?:www\.)?zohoapis\.([a-z.]+)$/.exec(host);
    return m ? `https://crm.zoho.${m[1]}` : null;
  } catch { return null; }
}

export function registerMe(api: FastifyInstance, deps: Deps): void {
  api.get("/me", async (req, reply) => {
    const u = req.user!;
    const zohoCrm = zohoCrmBase(deps.env.ZOHO_API_DOMAIN);
    // Which CRM is connected, its name for screens, and whether Sales OS may write to it.
    const crm = { provider: deps.env.CRM_PROVIDER, name: CRM_LABEL[deps.env.CRM_PROVIDER], readOnly: deps.env.CRM_READ_ONLY };
    // An API key (another app): its own id and role; email is the person it acts as, if any.
    if (u.id.startsWith("api:")) return { id: u.id, email: u.email ?? null, name: u.name ?? u.id, role: u.role, zohoUserId: u.zohoUserId ?? null, zohoCrmBase: zohoCrm, crm, apiKey: true };
    if (u.email) return { id: u.id, email: u.email, name: u.name ?? u.email, role: u.role, zohoUserId: u.zohoUserId ?? null, zohoCrmBase: zohoCrm, crm };
    // Dev-login session: the id is a fake CRM user id.
    const user = await findUser(deps, (u) => u.id === req.user!.id);
    if (!user) return reply.code(401).send({ error: "unauthorized" });
    return { id: user.id, name: user.name, email: user.email, role: user.role, zohoCrmBase: zohoCrm, crm };
  });
}

/** HMAC-signed session cookie `sos_session` (payload {userId, role, exp}). No server-side session store. */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { EnvConfig } from "../config/schema.js";
import type { CrmUser } from "../schemas/canonical.js";

export const SESSION_COOKIE = "sos_session";
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export type Role = CrmUser["role"];
export interface SessionPayload { userId: string; role: Role; exp: number }

const ROLES: readonly Role[] = ["salesperson", "manager", "ops_admin"];

function mac(data: string, secret: string): string {
  return createHmac("sha256", secret).update(data).digest("base64url");
}

export function signSession(p: SessionPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(p), "utf8").toString("base64url");
  return `${body}.${mac(body, secret)}`;
}

/** Returns the payload when the signature is valid and the session has not expired; otherwise null. */
export function verifySession(token: string | undefined | null, secret: string, now: Date): SessionPayload | null {
  if (!token || typeof token !== "string") return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1), "base64url");
  const expected = Buffer.from(mac(body, secret), "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<SessionPayload>;
    if (typeof p.userId !== "string" || !p.userId || typeof p.exp !== "number" || !ROLES.includes(p.role as Role)) return null;
    if (p.exp <= now.getTime()) return null;
    return { userId: p.userId, role: p.role as Role, exp: p.exp };
  } catch {
    return null;
  }
}

export function cookieOptions(env: EnvConfig, maxAgeSeconds: number) {
  return { path: "/", httpOnly: true, sameSite: "lax" as const, secure: env.NODE_ENV === "production", maxAge: maxAgeSeconds };
}

export function setSession(reply: FastifyReply, env: EnvConfig, now: Date, user: Pick<CrmUser, "id" | "role">): SessionPayload {
  const payload: SessionPayload = { userId: user.id, role: user.role, exp: now.getTime() + SESSION_TTL_MS };
  reply.setCookie(SESSION_COOKIE, signSession(payload, env.SESSION_SECRET), cookieOptions(env, SESSION_TTL_MS / 1000));
  return payload;
}

export function clearSession(reply: FastifyReply, env: EnvConfig): void {
  reply.clearCookie(SESSION_COOKIE, { path: "/", httpOnly: true, sameSite: "lax", secure: env.NODE_ENV === "production" });
}

export function readSession(req: FastifyRequest, env: EnvConfig, now: Date): SessionPayload | null {
  return verifySession(req.cookies?.[SESSION_COOKIE], env.SESSION_SECRET, now);
}

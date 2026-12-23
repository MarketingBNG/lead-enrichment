/**
 * "Connect Zoho People" (server-based OAuth client, ZOHO_PEOPLE_CLIENT_ID / _SECRET / _REDIRECT_URI): one connection for the company,
 * made by an admin of Sales OS who is also a Zoho People admin, for one scope (attendance, read only).
 * - The state is random, stored hashed, single use, 10 minutes, and bound to the signed-in admin.
 * - Zoho must grant exactly the attendance scope and a refresh token, and at least one person's day must be readable; otherwise the
 *   grant is revoked and nothing is kept.
 * - Only the refresh token is stored, AES-256-GCM encrypted with a key derived from the client secret (kept outside the database).
 * No token, code or state is ever returned, logged or put in an error.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import type { Deps } from "../deps.js";
import type { AttendancePort, Clock, KvStore } from "../ports/index.js";
import { createZohoPeople } from "../adapters/zoho/people.js";
import { istDayOf } from "../core/allocation.js";
import { loadConfig, setAttendance } from "./allocation.js";

export const PEOPLE_SCOPE = "ZohoPeople.attendance.READ";
const TOKEN_KEY = "attendance:oauth:token";
const pendingKey = (userId: string) => `attendance:oauth:pending:${userId}`;
const STATE_TTL_MS = 10 * 60_000;

export interface PeopleConnectConfig { clientId: string; clientSecret: string; redirectUri: string; accountsUrl: string; baseUrl: string; fetch: typeof fetch; clock: Clock }
export class PeopleConnectError extends Error {
  constructor(message: string, public code: "bad_state" | "scope" | "no_refresh_token" | "unreadable" | "wrong_region" | "failed" | "not_connected") { super(message); this.name = "PeopleConnectError"; }
}
interface Stored { v: 1; iv: string; ct: string; tag: string; at: string; by: string }

const host = (c: PeopleConnectConfig) => c.accountsUrl.replace(/\/$/, "");
const keyOf = (c: PeopleConnectConfig) => Buffer.from(hkdfSync("sha256", c.clientSecret, "sales-os:zoho-people", "refresh-token:v1", 32));
const sha = (s: string) => createHash("sha256").update(s).digest();
const parse = <T>(raw: string | null | undefined): T | null => { try { return raw ? JSON.parse(raw) as T : null; } catch { return null; } };

async function readToken(kv: KvStore, c: PeopleConnectConfig): Promise<string | null> {
  const s = parse<Stored>(await kv.get(TOKEN_KEY));
  if (!s) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", keyOf(c), Buffer.from(s.iv, "base64"));
    d.setAuthTag(Buffer.from(s.tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(s.ct, "base64")), d.final()]).toString("utf8");
  } catch { return null; } // the client secret changed: connect again
}
const portFor = (c: PeopleConnectConfig, refreshToken: string): AttendancePort =>
  createZohoPeople({ baseUrl: c.baseUrl, accountsUrl: c.accountsUrl, clientId: c.clientId, clientSecret: c.clientSecret, refreshToken, fetch: c.fetch, clock: c.clock });

/** Reads with the stored connection (looked up on every use, so connecting or disconnecting needs no restart). */
export function connectedPeople(kv: () => KvStore, c: PeopleConnectConfig): AttendancePort {
  let cur: { token: string; port: AttendancePort } | null = null;
  return {
    connected: async () => !!(await readToken(kv(), c)),
    async day(email, istDate) {
      const token = await readToken(kv(), c);
      if (!token) throw new Error("zoho_people_not_connected");
      if (cur?.token !== token) cur = { token, port: portFor(c, token) };
      return cur.port.day(email, istDate);
    },
  };
}
export async function peopleConnection(deps: Pick<Deps, "stores">): Promise<{ at: string; by: string } | null> {
  const s = parse<Stored>(await deps.stores.kv.get(TOKEN_KEY));
  return s ? { at: s.at, by: s.by } : null;
}

export async function startPeopleConnect(deps: Pick<Deps, "stores" | "clock">, c: PeopleConnectConfig, userId: string): Promise<{ url: string }> {
  const state = randomBytes(32).toString("base64url");
  await deps.stores.kv.set(pendingKey(userId), JSON.stringify({ h: sha(state).toString("base64"), exp: deps.clock.now().getTime() + STATE_TTL_MS }));
  const q = new URLSearchParams({ scope: PEOPLE_SCOPE, client_id: c.clientId, response_type: "code", access_type: "offline", prompt: "consent", redirect_uri: c.redirectUri, state });
  return { url: `${host(c)}/oauth/v2/auth?${q}` };
}

const revoke = (c: PeopleConnectConfig, token: string) =>
  c.fetch(`${host(c)}/oauth/v2/token/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }).toString(), signal: AbortSignal.timeout(10_000) }).then((r) => r.ok, () => false);

export async function completePeopleConnect(deps: Deps, c: PeopleConnectConfig, user: { id: string; name: string }, input: { code: string; state: string; accountsServer?: string }): Promise<{ readable: number; people: number }> {
  const kv = deps.stores.kv;
  const p = parse<{ h: string; exp: number }>(await kv.get(pendingKey(user.id)));
  const ok = !!p && !!input.state && timingSafeEqual(sha(input.state), Buffer.from(p.h, "base64")) && p.exp >= deps.clock.now().getTime();
  if (ok) await kv.set(pendingKey(user.id), ""); // single use, before the code is used
  if (!ok || !input.code) throw new PeopleConnectError("This connection link is invalid or expired. Start again.", "bad_state");
  // Never send the client secret to an address from the browser: only our own region is used.
  if (input.accountsServer && input.accountsServer.replace(/\/$/, "") !== host(c)) throw new PeopleConnectError("That Zoho account is in another Zoho region.", "wrong_region");
  const res = await c.fetch(`${host(c)}/oauth/v2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(15_000),
    body: new URLSearchParams({ grant_type: "authorization_code", code: input.code, client_id: c.clientId, client_secret: c.clientSecret, redirect_uri: c.redirectUri }).toString() }).catch(() => null);
  const t = (await res?.json().catch(() => ({})) ?? {}) as { access_token?: string; refresh_token?: string; scope?: string; error?: string };
  if (!res?.ok || !t.access_token) throw new PeopleConnectError(`Zoho did not accept the connection${t.error ? ` (${String(t.error).slice(0, 60)})` : ""}. Start again.`, "failed");
  const refuse = async (msg: string, code: PeopleConnectError["code"]): Promise<never> => { await revoke(c, t.refresh_token ?? t.access_token!); throw new PeopleConnectError(msg, code); };
  if (t.scope !== undefined && t.scope.split(/[\s,]+/).filter(Boolean).some((s) => s.toLowerCase() !== PEOPLE_SCOPE.toLowerCase())) return refuse("Zoho granted more than reading attendance. Nothing was saved.", "scope");
  if (!t.refresh_token) return refuse("Zoho did not return a lasting connection. Nothing was saved; try again.", "no_refresh_token");
  // It must be able to read the team (a Zoho People admin), before anything is kept.
  const emails = [...new Set((await loadConfig(deps)).reps.map((r) => r.email?.trim().toLowerCase()).filter((e): e is string => !!e))];
  const port = portFor(c, t.refresh_token), day = istDayOf(deps.clock.now());
  let readable = 0, why = "";
  for (let i = 0; i < emails.length; i += 4) await Promise.all(emails.slice(i, i + 4).map((e) => port.day(e, day).then(() => { readable++; }, (err: unknown) => { why ||= err instanceof Error ? err.message : String(err); })));
  if (!readable) {
    deps.log.warn({ err: why }, "zoho people: connected account cannot read anyone; not saved");
    return refuse("That Zoho account cannot read the team's attendance. Connect with a Zoho People admin. Nothing was saved.", "unreadable");
  }
  if (why) deps.log.warn({ readable, people: emails.length, err: why }, "zoho people: some people's attendance cannot be read");
  const iv = randomBytes(12), e = createCipheriv("aes-256-gcm", keyOf(c), iv), ct = Buffer.concat([e.update(t.refresh_token, "utf8"), e.final()]);
  await kv.set(TOKEN_KEY, JSON.stringify({ v: 1, iv: iv.toString("base64"), ct: ct.toString("base64"), tag: e.getAuthTag().toString("base64"), at: deps.clock.now().toISOString(), by: user.name } satisfies Stored));
  return { readable, people: emails.length };
}

/** Removes the connection here and at Zoho, and switches attendance off (allocation then works without it). */
export async function disconnectPeople(deps: Deps, c: PeopleConnectConfig, by: string): Promise<{ revokedAtZoho: boolean }> {
  if (!(await peopleConnection(deps))) throw new PeopleConnectError("Zoho People is not connected.", "not_connected");
  const token = await readToken(deps.stores.kv, c);
  await setAttendance(deps, "off", by);
  await deps.stores.kv.set(TOKEN_KEY, "");
  return { revokedAtZoho: token ? await revoke(c, token) : false };
}

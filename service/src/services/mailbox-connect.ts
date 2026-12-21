/**
 * Per-user Gmail consent (MAILBOX_PROVIDER=gmail_oauth; off by default). Each salesperson connects THEIR OWN mailbox, for one
 * scope (gmail.metadata: headers only). Least-privilege alternative to domain-wide delegation: Sales OS can read only mailboxes
 * whose owner consented, and each person can disconnect (or revoke at Google) at any time.
 *
 * Security:
 * - Start: only a signed-in Sales OS user, for their own address (must be a known salesperson / CRM user in the allowed domain).
 *   A random state (stored hashed, single use, 10 min) is bound to that user and their address; PKCE S256 verifier kept server-side.
 * - Callback: the same signed-in user must present the state (no login CSRF / account mix-up); the state is deleted before the
 *   code is used; the granted scope must be exactly gmail.metadata; the Google account's own address (Gmail getProfile) must equal
 *   the user's address. Any failure revokes what Google issued and stores nothing.
 * - Tokens: only the refresh token is stored, AES-256-GCM encrypted with MAILBOX_TOKEN_KEY (32 bytes, a secret kept outside the
 *   database) and bound to its mailbox (AAD), so a copied ciphertext cannot be used for another mailbox. Access tokens live only in
 *   memory. No token is ever returned by the API, logged or put in an error.
 * - Refresh refused with invalid_grant (revoked at Google, expired, password change...): the stored token is deleted, the mailbox
 *   drops out of the reading list and its coverage says "not connected", so the tracker shows email as unknown, never "none".
 * - Disconnect: deletes the token and the mailbox's history checkpoint (a reconnect reads in full) and, unless switched off
 *   (revokeOnDisconnect), revokes at Google.
 *
 * Google revocation is WIDER than this mailbox connection (web-server guide, "Revoking a token"): revoking removes every scope that
 * person granted to the Google Cloud project and invalidates that person's tokens for ALL of the project's OAuth clients. Only that
 * person is affected, never other users. So in a project shared with another client (e.g. the console's Google sign-in), a
 * revoke also drops that person's grant there. Modelled here:
 * - Disconnect: revokes (wider effect disclosed in the answer); can be switched off (MAILBOX_REVOKE_ON_DISCONNECT=false): the grant
 *   is then only deleted in Sales OS and stays listed in the person's Google account until they remove it.
 * - Reconnect: the old grant is NOT revoked (that would revoke the new one too); it is only discarded.
 * - A refused callback revokes what Google just issued (it must not stay usable). If that Google account is the person's own and
 *   they were already connected, their existing connection is revoked with it: it is marked "not connected" (reconnect).
 * - Recommended: a dedicated Google Cloud project for this client only (warned at start-up when it shares a project with the
 *   console sign-in client), so a revoke never touches anything but mailbox access.
 *   Email metadata already filed under leads is kept (a retention decision; see docs/lead-tracker.md).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Deps } from "../deps.js";
import type { KvStore, MailboxCoverage } from "../ports/index.js";
import { authorizationUrl, exchangeCode, OAuthError, randomToken, refreshAccess, revoke, scopeOk, type OAuthClient } from "../adapters/gmail/oauth.js";
import { coverageKey, historyKey } from "../adapters/gmail/index.js";
import { loadConfig } from "./allocation.js";

export const STATE_TTL_MS = 10 * 60_000;
/** One pending connection per user (a new start replaces it, so unused states never pile up). Holds the state's hash, not the state. */
const pendingKey = (userId: string) => `gmail:oauth:pending:${userId}`;
const hashState = (state: string) => createHash("sha256").update(state).digest();
const tokenKey = (mailbox: string) => `gmail:oauth:token:${mailbox}`;
export const CONNECTED_KEY = "gmail:oauth:connected";

export interface ConnectConfig {
  client: OAuthClient;
  /** 32-byte key for the stored refresh tokens (MAILBOX_TOKEN_KEY, base64). */
  tokenKey: Buffer;
  /** Workspace domain(s) a mailbox must be in (e.g. from ALLOWED_EMAIL_DOMAINS). Empty = any, not recommended. */
  domains: string[];
  fetch: typeof fetch;
  /** Revoke at Google on disconnect (default true). Revocation covers ALL of that person's grants to the Google Cloud project. */
  revokeOnDisconnect?: boolean;
}
/** What a Google revoke reaches (shown to people and returned by the API). */
export const REVOKE_SCOPE = "all of this person's access grants to the Google Cloud project that holds the Sales OS mailbox client (every client in that project); no other person is affected";
/** OAuth client ids look like "<project number>-<id>.apps.googleusercontent.com": same prefix = same Google Cloud project. */
export function sameGoogleProject(a: string | undefined, b: string | undefined): boolean {
  const p = (x?: string) => /^(\d+)-/.exec(x ?? "")?.[1];
  return !!p(a) && p(a) === p(b);
}
export class ConnectError extends Error {
  constructor(message: string, public code: "not_enabled" | "no_email" | "not_allowed" | "bad_state" | "scope" | "no_refresh_token" | "wrong_account" | "unconfirmed" | "not_connected") {
    super(message); this.name = "ConnectError";
  }
}
interface StoredState { userId: string; email: string; verifier: string; exp: number; /** sha256(state), base64. */ stateHash: string }
interface StoredToken { v: 1; iv: string; ct: string; tag: string; scope: string; connectedAt: string; connectedBy: string }

const norm = (e: string) => e.trim().toLowerCase();
const aad = (mailbox: string) => Buffer.from(`sales-os:gmail-oauth:v1:${mailbox}`);

export function parseTokenKey(b64: string): Buffer {
  const k = Buffer.from(b64, "base64");
  if (k.length !== 32) throw new Error("MAILBOX_TOKEN_KEY must be 32 bytes, base64-encoded");
  return k;
}
export function sealToken(key: Buffer, mailbox: string, token: string): Pick<StoredToken, "iv" | "ct" | "tag"> {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(aad(mailbox));
  const ct = Buffer.concat([c.update(token, "utf8"), c.final()]);
  return { iv: iv.toString("base64"), ct: ct.toString("base64"), tag: c.getAuthTag().toString("base64") };
}
export function openToken(key: Buffer, mailbox: string, s: Pick<StoredToken, "iv" | "ct" | "tag">): string {
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(s.iv, "base64"));
  d.setAAD(aad(mailbox));
  d.setAuthTag(Buffer.from(s.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(s.ct, "base64")), d.final()]).toString("utf8");
}

async function readJson<T>(kv: KvStore, key: string): Promise<T | null> {
  const raw = await kv.get(key);
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}
/**
 * Mailboxes to read. The list key is a read-modify-write (two people connecting at once, or two app copies, could drop an entry), so
 * it is not trusted alone: the source of truth is each mailbox's own grant key (written once per mailbox, never shared). Every
 * ELIGIBLE address (eligibleMailboxes: the same set allowed to connect) that holds a grant is read; listed ones without a grant are not.
 */
export async function connectedMailboxes(kv: KvStore, eligible: string[] = []): Promise<string[]> {
  const listed = (await readJson<string[]>(kv, CONNECTED_KEY)) ?? [];
  const out: string[] = [];
  for (const m of new Set([...listed, ...eligible.map(norm)])) if (await kv.get(tokenKey(m))) out.push(m);
  return out.sort();
}
async function setConnected(kv: KvStore, mailbox: string, on: boolean): Promise<void> {
  const list = new Set(await connectedMailboxes(kv));
  if (on) list.add(mailbox); else list.delete(mailbox);
  await kv.set(CONNECTED_KEY, JSON.stringify([...list].sort()));
}
async function setCoverageState(kv: KvStore, mailbox: string, state: MailboxCoverage["state"], problem?: string, now = new Date()): Promise<void> {
  const was = await readJson<MailboxCoverage>(kv, coverageKey(mailbox));
  const next: MailboxCoverage = { ...(was ?? {}), mailbox, state, updatedAt: now.toISOString() };
  if (problem) next.problem = problem; else delete next.problem;
  await kv.set(coverageKey(mailbox), JSON.stringify(next));
}

/** The salespeople who are expected to connect: allocation reps and CRM users with an address in an allowed domain. */
export async function expectedMailboxes(deps: Pick<Deps, "crm" | "stores">, domains: string[]): Promise<string[]> {
  const cfg = await loadConfig(deps as Deps);
  const users = await deps.crm.listUsers().catch(() => []);
  const all = [...cfg.reps.map((r) => r.email), ...users.filter((u) => u.role === "salesperson").map((u) => u.email)]
    .filter((e): e is string => !!e).map(norm);
  return [...new Set(all.filter((e) => !domains.length || domains.includes(e.split("@")[1] ?? "")))].sort();
}
/**
 * Everyone who MAY connect: allocation reps and CRM users of any role (managers too), in an allowed domain. The same set is
 * enumerated when the reading list is rebuilt (connectedMailboxes), so anyone allowed to connect is always found again from their
 * own stored grant, even if the shared list lost their entry in a race. ("Expected" above is narrower: who should connect.)
 */
export async function eligibleMailboxes(deps: Pick<Deps, "crm" | "stores">, domains: string[]): Promise<string[]> {
  const cfg = await loadConfig(deps as Deps);
  const users = await deps.crm.listUsers().catch(() => []);
  const all = [...cfg.reps.map((r) => r.email), ...users.map((u) => u.email)].filter((e): e is string => !!e).map(norm);
  return [...new Set(all.filter((e) => !domains.length || domains.includes(e.split("@")[1] ?? "")))].sort();
}
async function mayConnect(deps: Pick<Deps, "crm" | "stores">, email: string, domains: string[]): Promise<boolean> {
  return (await eligibleMailboxes(deps, domains)).includes(email);
}

/** Step 1: the Google consent address for the signed-in user's own mailbox. */
export async function startConnect(deps: Pick<Deps, "crm" | "stores" | "clock">, c: ConnectConfig, user: { id: string; email?: string }): Promise<{ url: string }> {
  if (!user.email) throw new ConnectError("Your Sales OS account has no email address", "no_email");
  const email = norm(user.email);
  if (!(await mayConnect(deps, email, c.domains))) throw new ConnectError("Only a salesperson's own company mailbox can be connected", "not_allowed");
  const state = randomToken(), verifier = randomToken(48);
  await deps.stores.kv.set(pendingKey(user.id), JSON.stringify({ userId: user.id, email, verifier, exp: deps.clock.now().getTime() + STATE_TTL_MS,
    stateHash: hashState(state).toString("base64") } satisfies StoredState));
  return { url: authorizationUrl(c.client, { state, codeVerifier: verifier, loginHint: email, ...(c.domains.length === 1 ? { hostedDomain: c.domains[0]! } : {}) }) };
}

/** Step 2: the code Google sent back. Stores the encrypted refresh token only when every check passes. */
export async function completeConnect(deps: Pick<Deps, "crm" | "stores" | "clock" | "log">, c: ConnectConfig, user: { id: string; email?: string },
  code: string, state: string): Promise<{ mailbox: string }> {
  const kv = deps.stores.kv;
  // The signed-in user's own pending connection: a state started by someone else can never match it (no login CSRF / account mix-up).
  const st = await readJson<StoredState>(kv, pendingKey(user.id));
  const matches = !!st && !!state && timingSafeEqual(hashState(state), Buffer.from(st.stateHash, "base64"));
  if (matches) await kv.set(pendingKey(user.id), ""); // single use, before the code is used
  if (!st || !matches || st.exp < deps.clock.now().getTime() || st.userId !== user.id || !user.email || norm(user.email) !== st.email || !code)
    throw new ConnectError("This connection link is invalid, expired or belongs to someone else. Start again.", "bad_state");
  const t = await exchangeCode(c.fetch, c.client, code, st.verifier);
  const refuse = async (msg: string, why: ConnectError["code"], consentingAccount?: string) => {
    // Must not stay usable. Google revokes ALL of that account's grants to the project: if it is the user's own account and they were
    // already connected, that connection is gone at Google too; say so here instead of finding out at the next refresh.
    await revoke(c.fetch, t.refreshToken ?? t.accessToken);
    const own = consentingAccount === undefined || consentingAccount === st.email;
    if (own && await readJson<StoredToken>(kv, tokenKey(st.email))) {
      await kv.set(tokenKey(st.email), "");
      await setConnected(kv, st.email, false);
      await setCoverageState(kv, st.email, "not_connected", "A failed reconnect revoked the earlier grant at Google: connect again", deps.clock.now());
      msg += " Your earlier connection was also revoked by Google (a revoke covers all your grants to Sales OS); connect again.";
    }
    throw new ConnectError(msg, why);
  };
  // Which account consented decides who a refusal's revoke reaches (Gmail getProfile works with any token holding gmail.metadata).
  if (!scopeOk(t.scope) || !t.refreshToken) {
    const pr = await c.fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", { headers: { authorization: `Bearer ${t.accessToken}` } }).catch(() => null);
    const acct = pr?.ok ? norm(((await pr.json().catch(() => ({}))) as { emailAddress?: string }).emailAddress ?? "") : undefined;
    if (!scopeOk(t.scope)) return refuse("Google granted a different permission than the one asked (read email headers only). Nothing was saved.", "scope", acct);
    return refuse("Google did not return a long-lived grant. Nothing was saved; try again.", "no_refresh_token", acct);
  }
  // Which Google account consented: its own mailbox address (gmail.metadata allows getProfile).
  const res = await c.fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", { headers: { authorization: `Bearer ${t.accessToken}` } }).catch(() => null);
  const profile = res?.ok ? await res.json().catch(() => ({})) as { emailAddress?: string } : {};
  if (!profile.emailAddress)
    return refuse("Google did not confirm which account was connected, so nothing was saved. Try again in a minute.", "unconfirmed");
  if (norm(profile.emailAddress) !== st.email)
    return refuse("The Google account you chose is not your own company mailbox. Nothing was saved.", "wrong_account", profile.emailAddress ? norm(profile.emailAddress) : undefined);
  const mailbox = st.email;
  const old = await readJson<StoredToken>(kv, tokenKey(mailbox));
  const rec: StoredToken = { v: 1, ...sealToken(c.tokenKey, mailbox, t.refreshToken), scope: t.scope, connectedAt: deps.clock.now().toISOString(), connectedBy: user.id };
  await kv.set(tokenKey(mailbox), JSON.stringify(rec));
  await setConnected(kv, mailbox, true);
  if (!old) await setCoverageState(kv, mailbox, "not_started", undefined, deps.clock.now());
  // A reconnect only discards the old grant: revoking it would revoke ALL this person's grants to the project, the new one included.
  deps.log.info({ event: "mailbox_connected", mailbox }, "mailbox connected (gmail.metadata)");
  return { mailbox };
}

export async function connectionStatus(deps: Pick<Deps, "stores">, email: string | undefined): Promise<{ connected: boolean; connectedAt: string | null; scope: string | null; coverage: MailboxCoverage | null }> {
  if (!email) return { connected: false, connectedAt: null, scope: null, coverage: null };
  const mailbox = norm(email);
  const t = await readJson<StoredToken>(deps.stores.kv, tokenKey(mailbox));
  return { connected: !!t, connectedAt: t?.connectedAt ?? null, scope: t?.scope ?? null, coverage: await readJson<MailboxCoverage>(deps.stores.kv, coverageKey(mailbox)) };
}

/** Disconnect (own mailbox, or a manager / admin for someone who left): revoke at Google, delete the token and the checkpoint. */
export async function disconnect(deps: Pick<Deps, "stores" | "clock" | "log">, c: ConnectConfig, mailboxIn: string, why = "disconnected"):
  Promise<{ revokedAtGoogle: boolean; revokeAttempted: boolean; revokeScope: string | null; note: string }> {
  const kv = deps.stores.kv, mailbox = norm(mailboxIn);
  const t = await readJson<StoredToken>(kv, tokenKey(mailbox));
  if (!t) throw new ConnectError("That mailbox is not connected", "not_connected");
  let revokedAtGoogle = false;
  const revokeAttempted = c.revokeOnDisconnect !== false;
  if (revokeAttempted) { try { revokedAtGoogle = await revoke(c.fetch, openToken(c.tokenKey, mailbox, t)); } catch { /* unreadable: deleted below */ } }
  await kv.set(tokenKey(mailbox), "");
  await kv.set(historyKey(mailbox), "");
  await setConnected(kv, mailbox, false);
  await setCoverageState(kv, mailbox, "not_connected", why, deps.clock.now());
  deps.log.info({ event: "mailbox_disconnected", mailbox, revokedAtGoogle, revokeAttempted }, "mailbox disconnected");
  const note = !revokeAttempted
    ? "Removed from Sales OS only. The grant stays listed in the Google account (Third-party access) until its owner removes it there."
    : revokedAtGoogle ? `Revoked at Google. This removed ${REVOKE_SCOPE}.`
      : "Removed from Sales OS, but Google did not confirm the revoke: remove Sales OS in the Google account's Third-party access.";
  return { revokedAtGoogle, revokeAttempted, revokeScope: revokeAttempted ? REVOKE_SCOPE : null, note };
}

/**
 * Access tokens for the Gmail adapter (accessToken option): refreshed from the stored grant, kept in memory only. A grant Google
 * refuses (invalid_grant: revoked, expired, password changed...) is removed and the mailbox marked not connected.
 */
export function oauthTokenSource(deps: Pick<Deps, "stores" | "clock" | "log">, c: ConnectConfig): (mailbox: string) => Promise<string> {
  const cache = new Map<string, { token: string; exp: number }>();
  return async (mailboxIn) => {
    const mailbox = norm(mailboxIn);
    const hit = cache.get(mailbox);
    const now = deps.clock.now().getTime();
    if (hit && hit.exp - 60_000 > now) return hit.token;
    const t = await readJson<StoredToken>(deps.stores.kv, tokenKey(mailbox));
    if (!t) throw new ConnectError(`Gmail: ${mailbox} is not connected`, "not_connected");
    let refreshToken: string;
    try { refreshToken = openToken(c.tokenKey, mailbox, t); }
    catch { throw new Error(`Gmail: the stored grant for ${mailbox} cannot be decrypted (MAILBOX_TOKEN_KEY changed?); reconnect`); }
    try {
      const s = await refreshAccess(c.fetch, c.client, refreshToken);
      cache.set(mailbox, { token: s.accessToken, exp: now + s.expiresIn * 1000 });
      return s.accessToken;
    } catch (err) {
      if (err instanceof OAuthError && err.code === "invalid_grant") {
        cache.delete(mailbox);
        await deps.stores.kv.set(tokenKey(mailbox), "");
        await setConnected(deps.stores.kv, mailbox, false);
        await setCoverageState(deps.stores.kv, mailbox, "not_connected", "Google refused the grant (revoked or expired): reconnect", deps.clock.now());
        deps.log.warn({ event: "mailbox_grant_revoked", mailbox }, "mailbox grant refused by Google; disconnected");
        throw new Error(`Gmail: ${mailbox} grant was revoked or expired (invalid_grant); reconnect`);
      }
      throw err;
    }
  };
}

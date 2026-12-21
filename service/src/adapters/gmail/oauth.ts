/**
 * Google OAuth 2.0 for web server apps (https://developers.google.com/identity/protocols/oauth2/web-server), per-user consent for
 * ONE scope: gmail.metadata (headers only). Used by services/mailbox-connect.ts; no other scope is ever requested.
 * - Authorization: response_type=code, access_type=offline (a refresh token), prompt=consent (Google returns a refresh token on
 *   re-consent too), include_granted_scopes=false (no scopes granted earlier are bundled in), login_hint + hd (the salesperson's
 *   own Workspace account), state (CSRF, single use), PKCE S256.
 * - Exchange / refresh / revoke at Google's token and revoke endpoints. Errors carry Google's error code only, never a token.
 */
import { createHash, randomBytes } from "node:crypto";
import { TransientError } from "../../ports/index.js";
import { GMAIL_SCOPE } from "./index.js";

export const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const REVOKE_URL = "https://oauth2.googleapis.com/revoke";

export interface OAuthClient { clientId: string; clientSecret: string; redirectUri: string }
export class OAuthError extends Error {
  /** Google's error code, e.g. invalid_grant (refresh token revoked or expired). */
  constructor(message: string, public code?: string, public status?: number) { super(message); this.name = "OAuthError"; }
}

export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");
export const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

export function authorizationUrl(c: OAuthClient, a: { state: string; codeVerifier: string; loginHint: string; hostedDomain?: string }): string {
  const q = new URLSearchParams({
    client_id: c.clientId, redirect_uri: c.redirectUri, response_type: "code", scope: GMAIL_SCOPE,
    access_type: "offline", prompt: "consent", include_granted_scopes: "false",
    state: a.state, code_challenge: pkceChallenge(a.codeVerifier), code_challenge_method: "S256", login_hint: a.loginHint,
    ...(a.hostedDomain ? { hd: a.hostedDomain } : {}),
  });
  return `${AUTH_URL}?${q}`;
}

async function tokenCall(f: typeof fetch, body: Record<string, string>, what: string): Promise<Record<string, unknown>> {
  const res = await f(TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
  const json = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) {
    const code = typeof json.error === "string" ? json.error : undefined;
    const msg = `Google ${what} failed (${res.status}${code ? ` ${code}` : ""})`;
    if (res.status >= 500 || res.status === 429) throw new TransientError(msg, undefined, res.status);
    throw new OAuthError(msg, code, res.status);
  }
  return json;
}

export interface TokenSet { accessToken: string; expiresIn: number; refreshToken?: string; scope: string }
function toTokenSet(j: Record<string, unknown>, what: string): TokenSet {
  if (typeof j.access_token !== "string") throw new OAuthError(`Google ${what}: no access token`);
  return { accessToken: j.access_token, expiresIn: typeof j.expires_in === "number" ? j.expires_in : 3600,
    ...(typeof j.refresh_token === "string" ? { refreshToken: j.refresh_token } : {}), scope: typeof j.scope === "string" ? j.scope : "" };
}

export async function exchangeCode(f: typeof fetch, c: OAuthClient, code: string, codeVerifier: string): Promise<TokenSet> {
  return toTokenSet(await tokenCall(f, { grant_type: "authorization_code", code, code_verifier: codeVerifier, client_id: c.clientId,
    client_secret: c.clientSecret, redirect_uri: c.redirectUri }, "code exchange"), "code exchange");
}
export async function refreshAccess(f: typeof fetch, c: OAuthClient, refreshToken: string): Promise<TokenSet> {
  return toTokenSet(await tokenCall(f, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: c.clientId, client_secret: c.clientSecret }, "token refresh"), "token refresh");
}
/** Best effort: true when Google confirmed. A failed revoke is reported, never retried with the token in a log. */
export async function revoke(f: typeof fetch, token: string): Promise<boolean> {
  try {
    const res = await f(REVOKE_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }).toString() });
    return res.ok;
  } catch { return false; }
}

/** The granted scopes must be exactly gmail.metadata (granular consent may grant less; nothing broader is accepted). */
export function scopeOk(granted: string): boolean {
  const s = granted.split(/\s+/).filter(Boolean);
  return s.length === 1 && s[0] === GMAIL_SCOPE;
}

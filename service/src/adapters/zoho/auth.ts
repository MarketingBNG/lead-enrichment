/**
 * Zoho OAuth access-token provider (refresh-token grant).
 * Docs: https://www.zoho.com/crm/developer/docs/api/v8/refresh.html
 *   POST {accounts-url}/oauth/v2/token?refresh_token=..&client_id=..&client_secret=..&grant_type=refresh_token
 *   -> { access_token, expires_in (seconds), api_domain, token_type }
 */
import type { Clock } from "../../ports/index.js";
import { TransientError } from "../../ports/index.js";

export interface TokenProvider {
  /** Returns a valid access token, refreshing when missing or within 60 s of expiry. */
  getToken(): Promise<string>;
  /** Drops the cached token (used after a 401 so the next call refreshes). */
  invalidate(): void;
}

export interface TokenProviderOptions {
  accountsUrl: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetch: typeof fetch;
  clock: Clock;
}

const EXPIRY_SKEW_MS = 60_000;

export class ZohoAuthError extends Error {
  constructor(message: string) { super(message); this.name = "ZohoAuthError"; }
}

export function createTokenProvider(opts: TokenProviderOptions): TokenProvider {
  let cached: { token: string; expiresAt: number } | null = null;
  let inflight: Promise<string> | null = null;

  async function refresh(): Promise<string> {
    const qs = new URLSearchParams({
      refresh_token: opts.refreshToken,
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      grant_type: "refresh_token",
    });
    let res: Response;
    try {
      res = await opts.fetch(`${opts.accountsUrl.replace(/\/$/, "")}/oauth/v2/token?${qs.toString()}`, { method: "POST" });
    } catch (e) {
      throw new TransientError(`Zoho token refresh failed: ${(e as Error).message}`);
    }
    if (res.status === 429 || res.status >= 500) throw new TransientError(`Zoho token refresh HTTP ${res.status}`);
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !body.access_token) {
      // Zoho returns 200 with {error:"invalid_code"} for a bad refresh token.
      throw new ZohoAuthError(`Zoho token refresh rejected: ${body.error ?? res.status}`);
    }
    const ttlMs = (body.expires_in ?? 3600) * 1000;
    cached = { token: body.access_token, expiresAt: opts.clock.now().getTime() + ttlMs };
    return body.access_token;
  }

  return {
    async getToken() {
      if (cached && opts.clock.now().getTime() < cached.expiresAt - EXPIRY_SKEW_MS) return cached.token;
      if (!inflight) inflight = refresh().finally(() => { inflight = null; });
      return inflight;
    },
    invalidate() { cached = null; },
  };
}

/**
 * Low-level Zoho CRM REST client: base `${apiDomain}/crm/v8`, OAuth header, token-bucket limiter,
 * and the error-classification rules of plan B6 (§13, §14).
 * Auth header docs: https://www.zoho.com/crm/developer/docs/api/v8/oauth-overview.html
 * Status codes:     https://www.zoho.com/crm/developer/docs/api/v8/status-codes.html
 */
import type { Clock } from "../../ports/index.js";
import { OutcomeUnknownError, TransientError } from "../../ports/index.js";
import type { TokenProvider } from "./auth.js";
import { counted, kindOf, zohoCredits } from "../../util/api-usage.js";

export const ZOHO_API_VERSION = "v8";

/** 4xx from Zoho (or a local pre-check). `details` carries Zoho's code/details or the missing fields. */
export class ZohoValidationError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly details?: unknown,
    /** canonical field names missing locally (stage evidence) */
    public readonly missingFields: string[] = [],
  ) {
    super(message);
    this.name = "ZohoValidationError";
  }
}

export interface ZohoRequest {
  method: "GET" | "POST" | "PUT" | "DELETE";
  /** path under /crm/v8, starting with "/" */
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** Extra request headers (e.g. If-Unmodified-Since). */
  headers?: Record<string, string>;
  /**
   * Whether a retry after an ambiguous failure is safe. Defaults: GET/PUT/DELETE true, POST false.
   * Read-only POSTs (COQL) and upserts with duplicate-check fields pass true.
   */
  idempotent?: boolean;
}

export interface ZohoHttp {
  /** Returns parsed JSON, or null for 204 No Content. */
  request<T = unknown>(req: ZohoRequest): Promise<T | null>;
}

export interface ZohoHttpOptions {
  apiDomain: string;
  tokens: TokenProvider;
  clock: Clock;
  fetch?: typeof fetch;
  /** token bucket: sustained requests per second (default 10) and burst (default = rate) */
  ratePerSecond?: number;
  burst?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const BEFORE_SEND_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET_BEFORE_SEND", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_CONNECT"]);

function errCode(e: unknown): string | undefined {
  const any = e as { code?: string; cause?: { code?: string } };
  return any?.cause?.code ?? any?.code;
}
function isAbort(e: unknown): boolean {
  const n = (e as { name?: string })?.name;
  return n === "AbortError" || n === "TimeoutError";
}

function parseRetryAfter(h: string | null): number | undefined {
  if (!h) return undefined;
  const s = Number(h);
  return Number.isFinite(s) ? s * 1000 : undefined;
}

export function createZohoHttp(opts: ZohoHttpOptions): ZohoHttp {
  const doFetch = opts.fetch ?? fetch;
  const base = `${opts.apiDomain.replace(/\/$/, "")}/crm/${ZOHO_API_VERSION}`;
  const rate = opts.ratePerSecond ?? 10;
  const capacity = opts.burst ?? rate;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let tokens = capacity;
  let last = opts.clock.now().getTime();

  async function acquire(): Promise<void> {
    for (;;) {
      const now = opts.clock.now().getTime();
      tokens = Math.min(capacity, tokens + ((now - last) / 1000) * rate);
      last = now;
      if (tokens >= 1) { tokens -= 1; return; }
      await sleep(Math.ceil(((1 - tokens) / rate) * 1000));
    }
  }

  function buildUrl(req: ZohoRequest): string {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) qs.set(k, String(v));
    const q = qs.toString();
    return `${base}${req.path}${q ? `?${q}` : ""}`;
  }

  async function once(req: ZohoRequest, idempotent: boolean): Promise<Response> {
    await acquire();
    const token = await opts.tokens.getToken();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await counted("zoho", kindOf(req.method, req.path), zohoCredits(req.path, req.body), () => doFetch(buildUrl(req), {
        method: req.method,
        headers: { ...(req.headers ?? {}), Authorization: `Zoho-oauthtoken ${token}`, ...(req.body !== undefined ? { "Content-Type": "application/json" } : {}) },
        ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
        signal: ctrl.signal,
      }), (r) => { const left = r.headers?.get?.("X-API-CREDITS-REMAINING"); return { status: r.status, ...(left ? { remaining: Number(left) } : {}) }; });
    } catch (e) {
      const what = `${req.method} ${req.path}`;
      if (!idempotent && (isAbort(e) || !BEFORE_SEND_CODES.has(errCode(e) ?? ""))) {
        throw new OutcomeUnknownError(`Zoho ${what}: ${isAbort(e) ? "timeout" : (e as Error).message} after request may have been sent`);
      }
      throw new TransientError(`Zoho ${what}: ${isAbort(e) ? "timeout" : (e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async request<T>(req: ZohoRequest): Promise<T | null> {
      const idempotent = req.idempotent ?? req.method !== "POST";
      let res = await once(req, idempotent);
      if (res.status === 401) {
        // Zoho rejects before processing on INVALID_TOKEN, so retrying once is safe for any method.
        opts.tokens.invalidate();
        res = await once(req, idempotent);
      }
      const what = `${req.method} ${req.path}`;
      if (res.status === 204) return null;
      if (res.status === 429) throw new TransientError(`Zoho ${what}: rate limited (429)`, parseRetryAfter(res.headers.get("retry-after")) ?? 60_000);
      if (res.status >= 500) {
        if (!idempotent) throw new OutcomeUnknownError(`Zoho ${what}: HTTP ${res.status} after request sent`);
        throw new TransientError(`Zoho ${what}: HTTP ${res.status}`, parseRetryAfter(res.headers.get("retry-after")));
      }
      const text = await res.text();
      const json = text ? (JSON.parse(text) as unknown) : null;
      if (res.status >= 400) {
        const j = json as { code?: string; message?: string; details?: unknown; data?: { code?: string; message?: string; details?: unknown }[] } | null;
        const first = j?.data?.[0];
        throw new ZohoValidationError(
          `Zoho ${what}: ${first?.message ?? j?.message ?? `HTTP ${res.status}`}`,
          res.status, first?.code ?? j?.code, first?.details ?? j?.details ?? j,
        );
      }
      return json as T;
    },
  };
}

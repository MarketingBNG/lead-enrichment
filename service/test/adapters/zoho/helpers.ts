import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { parse } from "yaml";
import { EnvConfig, PolicyConfig, ZohoMapping } from "../../../src/config/schema.js";
import type { Clock, Logger } from "../../../src/ports/index.js";

const cfgDir = join(dirname(fileURLToPath(import.meta.url)), "../../../../config");
export const mapping = ZohoMapping.parse(parse(readFileSync(join(cfgDir, "zoho-mapping.yaml"), "utf8")));
export const policy = PolicyConfig.parse(parse(readFileSync(join(cfgDir, "policy.yaml"), "utf8")));
// Write-mode tests: the adapter's write paths still exist behind ZOHO_READ_ONLY=false (read-only is tested separately).
export const env = EnvConfig.parse({ ZOHO_CLIENT_ID: "cid", ZOHO_CLIENT_SECRET: "sec", ZOHO_REFRESH_TOKEN: "rt", ZOHO_READ_ONLY: "false" });
export const readOnlyEnv = EnvConfig.parse({ ZOHO_CLIENT_ID: "cid", ZOHO_CLIENT_SECRET: "sec", ZOHO_REFRESH_TOKEN: "rt" });

export function fakeClock(start = "2026-11-05T10:00:00Z"): Clock & { advance(ms: number): void } {
  let t = Date.parse(start);
  return { now: () => new Date(t), advance: (ms) => { t += ms; } };
}
export const silentLog: Logger = { info() {}, warn() {}, error() {} };

export interface Call { url: string; method: string; body?: unknown; headers: Record<string, string> }
type Responder = (c: Call) => Response | Promise<Response>;

export function json(status: number, body?: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** Mock fetch: token endpoint auto-handled; other calls go through `routes` in order (first matcher wins). */
export function mockFetch(routes: [RegExp | ((c: Call) => boolean), Responder][]) {
  const calls: Call[] = [];
  let tokenN = 0;
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const c: Call = {
      url, method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    if (url.includes("/oauth/v2/token")) {
      tokenN++;
      return json(200, { access_token: `tok${tokenN}`, expires_in: 3600, api_domain: "https://www.zohoapis.com" });
    }
    calls.push(c);
    for (const [match, respond] of routes) {
      if (match instanceof RegExp ? match.test(`${c.method} ${url}`) : match(c)) return respond(c);
    }
    throw new Error(`unexpected ${c.method} ${url}`);
  }) as typeof fetch;
  return { fetch: fn, calls, tokenCount: () => tokenN };
}

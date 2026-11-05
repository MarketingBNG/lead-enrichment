import { describe, expect, it } from "vitest";
import { createTokenProvider } from "../../../src/adapters/zoho/auth.js";
import { createZohoHttp, ZohoValidationError } from "../../../src/adapters/zoho/http.js";
import { OutcomeUnknownError, TransientError } from "../../../src/ports/index.js";
import { fakeClock, json, mockFetch } from "./helpers.js";

function setup(routes: Parameters<typeof mockFetch>[0]) {
  const clock = fakeClock();
  const mf = mockFetch(routes);
  const tokens = createTokenProvider({ accountsUrl: "https://accounts.zoho.com", clientId: "c", clientSecret: "s", refreshToken: "r", fetch: mf.fetch, clock });
  const http = createZohoHttp({ apiDomain: "https://www.zohoapis.com", tokens, clock, fetch: mf.fetch, sleep: async () => {} });
  return { clock, mf, tokens, http };
}

describe("zoho auth", () => {
  it("refreshes once, caches, and refreshes again 60 s before expiry", async () => {
    const { clock, mf, tokens } = setup([]);
    expect(await tokens.getToken()).toBe("tok1");
    expect(await tokens.getToken()).toBe("tok1");
    expect(mf.tokenCount()).toBe(1);
    clock.advance(3600_000 - 61_000);
    expect(await tokens.getToken()).toBe("tok1");
    clock.advance(2_000); // now inside the 60 s skew
    expect(await tokens.getToken()).toBe("tok2");
    tokens.invalidate();
    expect(await tokens.getToken()).toBe("tok3");
  });
});

describe("zoho http", () => {
  it("uses v8 base url and the Zoho-oauthtoken header", async () => {
    const { mf, http } = setup([[/GET .*\/crm\/v8\/Leads\/1/, () => json(200, { data: [{ id: "1" }] })]]);
    await http.request({ method: "GET", path: "/Leads/1" });
    expect(mf.calls[0]!.headers.Authorization).toBe("Zoho-oauthtoken tok1");
  });

  it("on 401 invalidates the token and retries once", async () => {
    let n = 0;
    const { mf, http } = setup([[/Leads/, () => (++n === 1 ? json(401, { code: "INVALID_TOKEN" }) : json(200, { data: [{ id: "1" }] }))]]);
    const res = await http.request<{ data: { id: string }[] }>({ method: "GET", path: "/Leads/1" });
    expect(res?.data[0]!.id).toBe("1");
    expect(mf.tokenCount()).toBe(2);
    expect(mf.calls[1]!.headers.Authorization).toBe("Zoho-oauthtoken tok2");
  });

  it("429 -> TransientError with retryAfterMs", async () => {
    const { http } = setup([[/Leads/, () => json(429, { code: "TOO_MANY_REQUESTS" }, { "retry-after": "5" })]]);
    const err = await http.request({ method: "GET", path: "/Leads/1" }).catch((e) => e);
    expect(err).toBeInstanceOf(TransientError);
    expect(err.retryAfterMs).toBe(5000);
  });

  it("5xx on GET -> TransientError, 5xx on non-idempotent POST -> OutcomeUnknownError", async () => {
    const { http } = setup([[/./, () => json(503, {})]]);
    await expect(http.request({ method: "GET", path: "/Leads/1" })).rejects.toBeInstanceOf(TransientError);
    await expect(http.request({ method: "POST", path: "/Leads", body: {} })).rejects.toBeInstanceOf(OutcomeUnknownError);
  });

  it("send_mail timeout -> OutcomeUnknownError and no internal retry", async () => {
    const { mf, http } = setup([[/send_mail/, () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); }]]);
    await expect(http.request({ method: "POST", path: "/Leads/1/actions/send_mail", body: {} })).rejects.toBeInstanceOf(OutcomeUnknownError);
    expect(mf.calls).toHaveLength(1);
  });

  it("connection refused before send -> TransientError even for POST", async () => {
    const { http } = setup([[/./, () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }]]);
    await expect(http.request({ method: "POST", path: "/Leads", body: {} })).rejects.toBeInstanceOf(TransientError);
  });

  it("4xx -> ZohoValidationError carrying Zoho details", async () => {
    const { http } = setup([[/./, () => json(400, { data: [{ code: "MANDATORY_NOT_FOUND", message: "required field not found", details: { api_name: "Amount" }, status: "error" }] })]]);
    const err = await http.request({ method: "PUT", path: "/Deals/1", body: {} }).catch((e) => e);
    expect(err).toBeInstanceOf(ZohoValidationError);
    expect(err.code).toBe("MANDATORY_NOT_FOUND");
    expect(err.details).toEqual({ api_name: "Amount" });
  });

  it("token bucket waits when the burst is exhausted", async () => {
    const clock = fakeClock();
    const mf = mockFetch([[/./, () => json(200, {})]]);
    const tokens = createTokenProvider({ accountsUrl: "https://a", clientId: "c", clientSecret: "s", refreshToken: "r", fetch: mf.fetch, clock });
    const sleeps: number[] = [];
    const http = createZohoHttp({ apiDomain: "https://x", tokens, clock, fetch: mf.fetch, ratePerSecond: 2, sleep: async (ms) => { sleeps.push(ms); clock.advance(ms); } });
    for (let i = 0; i < 3; i++) await http.request({ method: "GET", path: "/x" });
    expect(sleeps).toEqual([500]);
  });
});

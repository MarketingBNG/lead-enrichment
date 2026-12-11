/** Spending: both apps' costs for a month and the totals (Admin page). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { saveDialerLink } from "../../src/services/dialer-link.js";
import { salesOsSpend, UIC_SPEND_PATH, type SpendingView } from "../../src/services/spending.js";

const NOW = "2026-12-20T10:00:00.000Z";
const zero = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, webSearches: 0, requests: 1 };

async function setup() {
  const t = setupEnrichment({ now: NOW });
  const log = t.deps.stores.aiSpend!;
  // December: 2 research calls ($2 + $1 at Sonnet list prices), 1 Gemini fresh-news call. November: 1 brief.
  await log.append({ ...zero, at: "2026-12-05T10:00:00.000Z", task: "lead_research", model: "claude-sonnet-5-5", batch: false, outputTokens: 200_000 });
  await log.append({ ...zero, at: "2026-12-06T10:00:00.000Z", task: "lead_research", model: "claude-sonnet-5-5", batch: false, inputTokens: 500_000 });
  await log.append({ ...zero, at: "2026-12-07T10:00:00.000Z", task: "lead_fresh_news", model: "gemini-4-hydrogen", batch: false, outputTokens: 100_000 });
  await log.append({ ...zero, at: "2026-11-07T10:00:00.000Z", task: "brief", model: "claude-sonnet-5-5", batch: false, outputTokens: 100_000 });
  for (let i = 0; i < 3; i++) await t.deps.stores.enrichment.reserveCredit("apollo", "2026-12-03", "backfill", 100);
  await t.deps.stores.kv.set("pdl:matches:2026-12", "7");
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  const ops = await login("ops_1");
  const get = async (q = "", cookies = ops) => app.inject({ method: "GET", url: `/api/admin/spending${q}`, cookies });
  const calls: Array<{ url: string; auth: string | null }> = [];
  let answer: () => Response = () => new Response("not found", { status: 404 });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
    return answer();
  });
  return { ...t, app, login, ops, get, calls, setAnswer: (f: () => Response) => { answer = f; } };
}
afterEach(() => vi.restoreAllMocks());

describe("Sales OS's own spending", () => {
  it("AI dollars per vendor and task, credits per provider, PDL matches; only the asked month", async () => {
    const t = await setup();
    const dec = await salesOsSpend(t.deps, "2026-12");
    expect(dec.lines).toEqual([
      { vendor: "anthropic", feature: "lead_research", kind: "usage", units: 2, unit: "calls", usd: 3, estimated: true },
      { vendor: "gemini", feature: "lead_fresh_news", kind: "usage", units: 1, unit: "calls", usd: 0.75, estimated: true },
      { vendor: "apollo", feature: "enrichment", kind: "plan", units: 3, unit: "credits", usd: null, estimated: false },
      { vendor: "pdl", feature: "title_lookup", kind: "plan", units: 7, unit: "credits", usd: null, estimated: false },
    ]);
    const nov = await salesOsSpend(t.deps, "2026-11");
    expect(nov.lines).toEqual([{ vendor: "anthropic", feature: "brief", kind: "usage", units: 1, unit: "calls", usd: 1, estimated: true }]);
  });

  it("a month wholly before the spend log started reads research runs of that month only", async () => {
    const t = await setup();
    expect((await salesOsSpend(t.deps, "2026-10")).lines).toEqual([]);
  });
});

describe("GET /api/admin/spending", () => {
  it("admins only; month checked", async () => {
    const t = await setup();
    expect((await t.get("", await t.login("mgr_1"))).statusCode).toBe(403);
    expect((await t.get("", await t.login("rep_1"))).statusCode).toBe(403);
    expect((await t.get("?month=2026-13")).statusCode).toBe(400);
    expect((await t.get("?month=2027-01")).json().message).toMatch(/not started/);
    expect((await t.get("?month=2025-10")).json().message).toMatch(/kept back to 2025-11/);
    const v = (await t.get()).json() as SpendingView;
    expect(v).toMatchObject({ month: "2026-12", current: true });
    expect((await t.get("?month=2026-11")).json()).toMatchObject({ month: "2026-11", current: false });
  });

  it("no Dialer link: UIC is off, the total is Sales OS alone, marked incomplete", async () => {
    const t = await setup();
    const v = (await t.get()).json() as SpendingView;
    expect(v.uic.status).toBe("off");
    expect(t.calls).toEqual([]);
    expect(v.totals).toEqual({ usage: { sales_os: 3.75, uic: null }, total: 3.75, complete: false });
    expect(v).not.toHaveProperty("fixed");
  });

  it("monthly bills are gone: the old save route answers 404", async () => {
    const t = await setup();
    expect((await t.app.inject({ method: "PUT", url: "/api/admin/spending/fixed", payload: { costs: [] }, cookies: t.ops })).statusCode).toBe(404);
  });

  it("reads UIC's lines with the Dialer link's token and adds them to the total", async () => {
    const t = await setup();
    await saveDialerLink(t.deps, { url: "https://calls.example.com/v1/sales-os/events", token: "uicl_secret_token_1234", enabled: true });
    t.setAnswer(() => Response.json({ app: "uic", month: "2026-12", updatedAt: NOW, lines: [
      { vendor: "anthropic", feature: "translation", kind: "usage", units: 900, unit: "calls", usd: 4.86, estimated: true },
      { vendor: "fireflies", feature: "transcription", kind: "plan", units: 41000, unit: "minutes", usd: null, estimated: false },
    ] }));
    const v = (await t.get()).json() as SpendingView;
    expect(t.calls[0]).toEqual({ url: `https://calls.example.com${UIC_SPEND_PATH}?month=2026-12`, auth: "Bearer uicl_secret_token_1234" });
    expect(v.uic).toMatchObject({ status: "ok", spend: { app: "uic", lines: [{ feature: "translation" }, { feature: "transcription" }] } });
    expect(v.totals).toEqual({ usage: { sales_os: 3.75, uic: 4.86 }, total: 8.61, complete: true });
    expect(JSON.stringify(v)).not.toContain("uicl_secret");
  });

  it("UIC failing, answering another month or an odd shape is shown as an error, never a wrong total", async () => {
    const t = await setup();
    await saveDialerLink(t.deps, { url: "https://calls.example.com/x", token: "uicl_secret_token_1234", enabled: false });
    expect(((await t.get()).json() as SpendingView).uic).toMatchObject({ status: "error", message: expect.stringMatching(/404 \(its spending route is not live yet\)/) });
    t.setAnswer(() => Response.json({ month: "2026-11", lines: [] }));
    expect(((await t.get()).json() as SpendingView).uic).toMatchObject({ status: "error", message: expect.stringMatching(/2026-11, not 2026-12/) });
    t.setAnswer(() => Response.json({ month: "2026-12", lines: "x" }));
    expect(((await t.get()).json() as SpendingView).uic).toMatchObject({ status: "error", message: expect.stringMatching(/shape/) });
    t.setAnswer(() => new Response("<html>", { status: 200 }));
    expect(((await t.get()).json() as SpendingView).uic).toMatchObject({ status: "error", message: expect.stringMatching(/not JSON/) });
    // A dollar figure sent as text fails the whole answer rather than quietly counting as $0.
    t.setAnswer(() => Response.json({ month: "2026-12", lines: [{ vendor: "anthropic", feature: "x", kind: "usage", units: 1, unit: "calls", usd: "4.86", estimated: true }] }));
    expect(((await t.get()).json() as SpendingView).uic.status).toBe("error");
    // A redirect is never followed (its target was never checked to be a public host).
    t.setAnswer(() => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } }));
    expect(((await t.get()).json() as SpendingView).uic).toMatchObject({ status: "error", message: expect.stringMatching(/302 \(a redirect/) });
    expect(t.calls.every((c) => c.url.startsWith("https://calls.example.com/"))).toBe(true);
    t.setAnswer(() => { throw new TypeError("fetch failed"); });
    const v = (await t.get()).json() as SpendingView;
    expect(v.uic.status).toBe("error");
    expect(v.totals.complete).toBe(false);
  });
});

describe("UIC plan lines", () => {
  it("a plan line's dollars are never added (its use is covered by the plan)", async () => {
    const t = await setup();
    await saveDialerLink(t.deps, { url: "https://calls.example.com/x", token: "uicl_secret_token_1234", enabled: true });
    t.setAnswer(() => Response.json({ month: "2026-12", lines: [{ vendor: "fireflies", feature: "transcription", kind: "plan", units: 900, unit: "minutes", usd: 290, estimated: false }] }));
    const v = (await t.get()).json() as SpendingView;
    expect(v.uic).toMatchObject({ status: "ok", spend: { lines: [{ usd: null }] } });
    expect(v.totals.usage.uic).toBe(0);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { channelNotifier, lastAlertSend } from "../../src/services/alerts.js";
import { logNotifier } from "../../src/adapters/notify/index.js";

/** Alert channel (G02): settings, the test button, the status shown in Admin, and what the notifier does with a channel. */
const HOOK = "https://cliq.zoho.in/company/1/api/v2/channelsbyname/alerts/message?zapikey=secretkey5555";

async function setup(env: Record<string, string> = {}) {
  const t = setupEnrichment({ env });
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "ops_1" } });
  const ops = { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  const put = (payload: object) => app.inject({ method: "PUT", url: "/api/admin/alerts", payload, cookies: ops });
  const get = async () => (await app.inject({ method: "GET", url: "/api/admin/alerts", cookies: ops })).json();
  const posts: Array<{ url: string; body: { text: string; userId: string; link?: string } }> = [];
  let answer = 200;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    posts.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(answer < 300 ? "" : "nope", { status: answer });
  });
  return { ...t, app, ops, put, get, posts, setAnswer: (s: number) => { answer = s; } };
}
afterEach(() => vi.restoreAllMocks());

describe("alert channel settings", () => {
  it("saves the address without ever showing or logging it in full; the status line says where alerts go", async () => {
    const t = await setup();
    expect(await t.get()).toMatchObject({ url: { set: false }, enabled: false, sending: null, lastSend: null });
    expect((await t.put({ enabled: true })).statusCode).toBe(400);
    expect((await t.put({ url: "http://cliq.zoho.in/x?zapikey=secretkey1111" })).statusCode).toBe(400);
    const ok = await t.put({ url: HOOK });
    expect(ok.json()).toMatchObject({ url: { set: true, host: "cliq.zoho.in", hint: "5555" }, enabled: false, sending: null });
    expect(ok.body).not.toContain("secretkey");
    expect((await t.put({ enabled: true })).json().sending).toEqual({ source: "admin", host: "cliq.zoho.in" });
    expect((await t.put({ url: null })).json()).toMatchObject({ url: { set: false }, enabled: false, sending: null });
    const audit = JSON.stringify(await t.deps.stores.audit.forRecord({ type: "alerts", id: "channel" } as never));
    expect(audit).toContain("switched on");
    expect(audit).not.toContain("secretkey");
    const act = await t.app.inject({ method: "GET", url: "/api/activity?limit=50", cookies: t.ops });
    expect(act.statusCode).toBe(200);
    expect(act.body).not.toContain("secretkey");
  });

  it("the server variable is the fallback and is shown by host only; a salesperson cannot reach the settings", async () => {
    const t = await setup({ ALERT_WEBHOOK_URL: "https://hooks.example.com/services/T0/B0/envsecret7777" });
    const v = await t.get();
    expect(v.sending).toEqual({ source: "server", host: "hooks.example.com" });
    expect(JSON.stringify(v)).not.toContain("envsecret");
    const rep = await t.app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "rep_1" } });
    const cookies = { [SESSION_COOKIE]: rep.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    expect((await t.app.inject({ method: "GET", url: "/api/admin/alerts", cookies })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/api/admin/alerts/test", cookies })).statusCode).toBe(403);
  });

  it("Send test alert posts to the channel, records the result, and says so when nothing is set", async () => {
    const t = await setup();
    expect((await t.app.inject({ method: "POST", url: "/api/admin/alerts/test", cookies: t.ops })).statusCode).toBe(400);
    await t.put({ url: HOOK }); await t.put({ enabled: true });
    const r = (await t.app.inject({ method: "POST", url: "/api/admin/alerts/test", cookies: t.ops })).json();
    expect(r).toMatchObject({ ok: true, status: 200, sentTo: "admin" });
    expect(t.posts).toHaveLength(1);
    expect(t.posts[0]!.url).toBe(HOOK);
    expect(t.posts[0]!.body.text).toMatch(/test alert/);
    expect((await t.get()).lastSend).toMatchObject({ ok: true, status: 200, test: true });
    t.setAnswer(500);
    const bad = (await t.app.inject({ method: "POST", url: "/api/admin/alerts/test", cookies: t.ops })).json();
    expect(bad).toMatchObject({ ok: false, status: 500, error: "nope" });
    expect((await t.get()).lastSend).toMatchObject({ ok: false, status: 500, error: "nope" });
  });
});

describe("channel notifier", () => {
  it("posts {text, userId, link} to the saved channel, records failures, and falls back to the log when nothing is set", async () => {
    const t = await setup();
    const log = vi.fn(async () => undefined);
    const n = channelNotifier(() => ({ stores: t.deps.stores, clock: t.deps.clock, log: t.deps.log }), undefined, { notify: log });
    await n.notify("managers", "Budget at 70%", "https://app/x");
    expect(t.posts).toHaveLength(0);
    expect(log).toHaveBeenCalledTimes(1);
    await t.put({ url: HOOK }); await t.put({ enabled: true });
    await n.notify("managers", "Budget at 90%", "https://app/x");
    expect(t.posts).toEqual([{ url: HOOK, body: { text: "Budget at 90%\nhttps://app/x", userId: "managers", link: "https://app/x" } }]);
    expect(await lastAlertSend(t.deps)).toMatchObject({ ok: true, status: 200 });
    // A refusal is remembered (and never throws); the same refusal again does not rewrite the record within a minute.
    t.setAnswer(401);
    await n.notify("managers", "again");
    expect(await lastAlertSend(t.deps)).toMatchObject({ ok: false, status: 401 });
    const at = (await lastAlertSend(t.deps))!.at;
    t.deps.clock.advance(5_000);
    await n.notify("managers", "again 2");
    expect((await lastAlertSend(t.deps))!.at).toBe(at);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("the server variable is used when no channel is saved; a fetch that throws never fails the sender", async () => {
    const t = await setup();
    const n = channelNotifier(() => ({ stores: t.deps.stores, clock: t.deps.clock, log: t.deps.log }), "https://hooks.example.com/a/b/c", logNotifier(t.deps.log));
    await n.notify("ops", "hello");
    expect(t.posts[0]!.url).toBe("https://hooks.example.com/a/b/c");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) }));
    t.deps.clock.advance(120_000);
    await expect(n.notify("ops", "again")).resolves.toBeUndefined();
    expect(await lastAlertSend(t.deps)).toMatchObject({ ok: false, status: 0, error: expect.stringContaining("ECONNRESET") });
  });

  it("a settings read that fails does not lose the alert; the address never appears in a stored error", async () => {
    const t = await setup();
    const kvGet = t.deps.stores.kv.get.bind(t.deps.stores.kv);
    t.deps.stores.kv.get = async (k) => { if (k === "alerts:settings") throw new Error("db down"); return kvGet(k); };
    const n = channelNotifier(() => ({ stores: t.deps.stores, clock: t.deps.clock, log: t.deps.log }), "https://hooks.example.com/a/b/envsecret8888", logNotifier(t.deps.log));
    await n.notify("ops", "hello");
    expect(t.posts).toHaveLength(1);
    // A malformed address makes the HTTP client quote it in its error: it is replaced before it is stored.
    const bad = "hooks.example.com/a?zapikey=envsecret9999";
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError(`Failed to parse URL from ${bad}`));
    t.deps.clock.advance(120_000);
    await channelNotifier(() => ({ stores: t.deps.stores, clock: t.deps.clock, log: t.deps.log }), bad, logNotifier(t.deps.log)).notify("ops", "again");
    const last = JSON.stringify(await lastAlertSend(t.deps));
    expect(last).toContain("[address]");
    expect(last).not.toContain("envsecret9999");
  });
});

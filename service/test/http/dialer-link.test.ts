import { afterEach, describe, expect, it, vi } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { loadConfig, saveConfig } from "../../src/services/allocation.js";
import { dialerEventsFor, handleDialerNotify } from "../../src/services/dialer-link.js";
import { makeEvent } from "../../src/util/envelope.js";

/** Instant updates to the dialer: settings, "Send test event", and the events allocation changes send. */
const URL_ = "https://calls.example.com/v1/sales-os/events";

async function setup() {
  const t = setupEnrichment({ env: { ALLOWED_EMAIL_DOMAINS: "example.com" } });
  const cfg = await loadConfig(t.deps);
  cfg.reps = [{ ...cfg.reps[0]!, key: "r1", name: "Riya", email: "rep1@example.com" }, { ...cfg.reps[0]!, key: "r2", name: "Sam", email: "rep2@example.com" }];
  await saveConfig(t.deps, cfg);
  const asg = { tier: "A", leadType: "form", rowId: null, slaDueAt: "2026-03-02T06:00:00Z", reassignAt: "2026-03-02T07:00:00Z", missedBy: [], warned: {}, overrides: 0, calls: [], log: [] };
  t.crm.addLead({ id: "L1", lastName: "One", company: "Acme", ownerId: "rep_1" } as never);
  t.crm.addLead({ id: "L2", lastName: "Two", company: "Beta" } as never);
  await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({
    L1: { ...asg, leadId: "L1", rep: "r1", assignedAt: "2026-03-02T05:00:00Z" },
    L2: { ...asg, leadId: "L2", rep: null, assignedAt: "2026-03-02T05:00:00Z" },
  }));
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "ops_1" } });
  const ops = { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  const put = (payload: object) => app.inject({ method: "PUT", url: "/api/admin/dialer-link", payload, cookies: ops });
  const posts: Array<{ url: string; auth: string | null; body: unknown }> = [];
  let answer = 202;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    posts.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
    return new Response(answer < 300 ? '{"accepted":true}' : '{"error":"no"}', { status: answer });
  });
  return { ...t, app, ops, put, posts, setAnswer: (s: number) => { answer = s; } };
}
afterEach(() => vi.restoreAllMocks());

describe("dialer link settings", () => {
  it("saves the address, token and switch; never shows the token; checks input", async () => {
    const t = await setup();
    expect((await t.app.inject({ method: "GET", url: "/api/admin/dialer-link", cookies: t.ops })).json()).toMatchObject({ url: null, enabled: false, token: { set: false } });
    expect((await t.put({ url: "http://calls.example.com/x" })).statusCode).toBe(400);
    expect((await t.put({ token: "short" })).statusCode).toBe(400);
    expect((await t.put({ enabled: true })).json().message).toMatch(/address and token first/);
    const ok = await t.put({ url: URL_, token: "uicl_secret_token_1234" });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).not.toContain("uicl_secret");
    expect(ok.json()).toMatchObject({ url: URL_, enabled: false, token: { set: true, hint: "1234" } });
    expect((await t.put({ enabled: true })).json().enabled).toBe(true);
    // Removing the token switches the link off.
    expect((await t.put({ token: null })).json()).toMatchObject({ enabled: false, token: { set: false } });
    const audit = JSON.stringify(await t.deps.stores.audit.forRecord({ type: "dialer_link", id: "dialer" } as never));
    expect(audit).toContain("switched on");
    expect(audit).not.toContain("uicl_secret");
  });

  it("Send test event posts {event: test} with the Bearer token and shows the answer", async () => {
    const t = await setup();
    expect((await t.app.inject({ method: "POST", url: "/api/admin/dialer-link/test", cookies: t.ops })).statusCode).toBe(400);
    await t.put({ url: URL_, token: "uicl_secret_token_1234" });
    const r = await t.app.inject({ method: "POST", url: "/api/admin/dialer-link/test", cookies: t.ops });
    expect(r.json()).toEqual({ status: 202, ok: true, body: '{"accepted":true}', ms: expect.any(Number) });
    expect(t.posts).toEqual([{ url: URL_, auth: "Bearer uicl_secret_token_1234", body: { event: "test" } }]);
    t.setAnswer(401);
    expect((await t.app.inject({ method: "POST", url: "/api/admin/dialer-link/test", cookies: t.ops })).json()).toMatchObject({ status: 401, ok: false });
    expect((await t.app.inject({ method: "GET", url: "/api/admin/dialer-link", cookies: t.ops })).json().lastSend).toMatchObject({ event: "test", status: 401, ok: false });
  });
});

describe("dialer events from allocation changes", () => {
  it("a lead given to a rep, moved to another, and closed are each sent once; nothing while switched off", async () => {
    const t = await setup();
    const assign = (id: string, rep: string) => t.app.inject({ method: "POST", url: `/api/allocation/lead/${id}/assign`, payload: { rep, reason: "test move" }, cookies: t.ops });
    expect((await assign("L1", "r2")).statusCode).toBe(200);
    await t.drain();
    expect(t.posts).toHaveLength(0); // switched off
    await t.put({ url: URL_, token: "uicl_secret_token_1234", enabled: true });
    expect((await assign("L2", "r1")).statusCode).toBe(200);
    expect((await assign("L1", "r1")).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 10)); // queued after the save, without waiting
    await t.drain();
    expect(t.posts.map((p) => p.body)).toEqual([{ event: "allocated", leadId: "L2" }, { event: "moved", leadId: "L1" }]);
  });

  it("works out allocated, moved and closed from the state before and after a save", () => {
    const a = (rep: string | null, closed = false) => ({ rep, closed }) as never;
    expect(dialerEventsFor({ A: a("r1"), B: a("r1"), C: a(null), D: a("r1"), E: a("r2") }, { A: a("r2"), B: a("r1", true), C: a("r1"), D: a("r1"), F: a("r1") }))
      .toEqual([{ event: "moved", leadId: "A" }, { event: "closed", leadId: "B" }, { event: "allocated", leadId: "C" }, { event: "allocated", leadId: "F" }, { event: "closed", leadId: "E" }]);
  });

  it("sends 'callback' when an open lead's callback is set, moved or cleared, and nothing when it is unchanged", () => {
    const cb = (outcome?: string, callbackAt?: string, rep = "r1") => ({ rep, closed: false, ...(outcome ? { outcome } : {}), ...(callbackAt ? { callbackAt } : {}) }) as never;
    const T1 = "2026-12-10T05:30:00.000Z", T2 = "2026-12-10T08:30:00.000Z";
    expect(dialerEventsFor(
      { A: cb(), B: cb("callback", T1), C: cb("callback", T1), D: cb("callback", T1), E: cb("no_answer"), F: cb("callback", T1) },
      { A: cb("callback", T1), B: cb("callback", T2), C: cb("callback"), D: cb("callback", T1), E: cb("connected"), F: cb("callback", T2, "r2") },
    )).toEqual([{ event: "callback", leadId: "A" }, { event: "callback", leadId: "B" }, { event: "callback", leadId: "C" }, { event: "moved", leadId: "F" }]);
  });

  it("retries when the dialer is down or busy, not when it refuses the token", async () => {
    const t = await setup();
    await t.put({ url: URL_, token: "uicl_secret_token_1234", enabled: true });
    const env = makeEvent(t.deps, { type: "dialer.notify", source: "system", object: { type: "lead", id: "L1" }, key: "k1", data: { event: "closed", leadId: "L1" } });
    t.setAnswer(503);
    await expect(handleDialerNotify(t.deps, env)).rejects.toThrow(/503/);
    t.setAnswer(401);
    await expect(handleDialerNotify(t.deps, env)).resolves.toBeUndefined();
    t.setAnswer(202);
    await handleDialerNotify(t.deps, env);
    expect(t.posts.at(-1)).toMatchObject({ body: { event: "closed", leadId: "L1" } });
  });

  it("API keys cannot reach the settings", async () => {
    const t = await setup();
    const key = (await t.app.inject({ method: "POST", url: "/api/admin/api-keys", payload: { name: "k", role: "ops_admin" }, cookies: t.ops })).json().key as string;
    expect((await t.app.inject({ method: "GET", url: "/api/admin/dialer-link", headers: { "x-api-key": key } })).statusCode).toBe(403);
  });
});

describe("dialer link address checks", () => {
  it("no passwords in the address, no private or local hosts on the live server, redirects not followed", async () => {
    const { dialerUrlProblem, postDialerEvent } = await import("../../src/services/dialer-link.js");
    expect(dialerUrlProblem("https://u:p@calls.example.com/x", false)).toMatch(/password/);
    expect(dialerUrlProblem("https://10.0.0.5/x", true)).toMatch(/public/);
    expect(dialerUrlProblem("https://localhost/x", true)).toMatch(/public/);
    expect(dialerUrlProblem("https://192.168.1.4/x", true)).toMatch(/public/);
    for (const h of ["[::ffff:127.0.0.1]", "[::ffff:10.0.0.1]", "[::ffff:169.254.169.254]", "foo.localhost", "localhost."]) expect(dialerUrlProblem(`https://${h}/x`, true), h).toMatch(/public/);
    expect(dialerUrlProblem("https://calls.example.com/v1/sales-os/events", true)).toBeNull();
    expect(dialerUrlProblem("http://localhost:8000/x", false)).toBeNull();
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 302, headers: { location: "http://10.0.0.1/" } }));
    expect(await postDialerEvent({ url: "https://calls.example.com/x", token: "t".repeat(24) }, { event: "test" })).toMatchObject({ ok: false, status: 302 });
    expect(spy.mock.calls[0]![1]).toMatchObject({ redirect: "manual" });
  });
});

describe("PUT/GET /api/dialer-link (the dialer sets its own link)", () => {
  it("a dialer key saves the link, switches it on, sends a test and reads it back without the token; audited", async () => {
    const t = await setup();
    const mk = async (body: object) => (await t.app.inject({ method: "POST", url: "/api/admin/api-keys", payload: body, cookies: t.ops })).json().key as string;
    const dialer = await mk({ name: "UIC Dialer", role: "salesperson", actsForAny: true });
    const put = (key: string, payload: object, extra: Record<string, string> = {}) => t.app.inject({ method: "PUT", url: "/api/dialer-link", headers: { "x-api-key": key, ...extra }, payload });
    const tok = "uicl_dialer_token_abcdef123456";
    const r = await put(dialer, { url: URL_, token: tok });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, status: 202, ms: expect.any(Number) });
    expect(t.posts.at(-1)).toEqual({ url: URL_, auth: `Bearer ${tok}`, body: { event: "test" } });
    const g = await t.app.inject({ method: "GET", url: "/api/dialer-link", headers: { "x-api-key": dialer } });
    expect(g.json()).toMatchObject({ url: URL_, enabled: true, lastStatus: 202 });
    expect(g.json().lastEventAt).toBeTruthy();
    expect(g.body).not.toContain(tok);
    expect((await t.app.inject({ method: "GET", url: "/api/admin/dialer-link", cookies: t.ops })).json()).toMatchObject({ enabled: true, token: { set: true, hint: "3456" } });
    const audit = JSON.stringify(await t.deps.stores.audit.forRecord({ type: "dialer_link", id: "dialer" } as never));
    expect(audit).toContain("UIC Dialer");
    expect(audit).not.toContain(tok);
    // Refused: other keys, console users, x-act-as, bad url or token.
    expect((await put(await mk({ name: "Mgr", role: "manager" }), { url: URL_, token: tok })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "PUT", url: "/api/dialer-link", cookies: t.ops, payload: { url: URL_, token: tok } })).statusCode).toBe(403);
    expect((await put(dialer, { url: URL_, token: tok }, { "x-act-as": "rep1@example.com" })).statusCode).toBe(400);
    expect((await put(dialer, { url: "http://calls.example.com/x", token: tok })).statusCode).toBe(400);
    expect((await put(dialer, { url: URL_, token: "short" })).statusCode).toBe(400);
  });

  it("an address that redirects is saved switched off and reported", async () => {
    const t = await setup();
    const dialer = (await t.app.inject({ method: "POST", url: "/api/admin/api-keys", payload: { name: "D", role: "salesperson", actsForAny: true }, cookies: t.ops })).json().key as string;
    t.setAnswer(302);
    const r = await t.app.inject({ method: "PUT", url: "/api/dialer-link", headers: { "x-api-key": dialer }, payload: { url: URL_, token: "uicl_dialer_token_abcdef123456" } });
    expect(r.json()).toMatchObject({ ok: false, status: 302, error: expect.stringMatching(/redirects/) });
    expect((await t.app.inject({ method: "GET", url: "/api/dialer-link", headers: { "x-api-key": dialer } })).json().enabled).toBe(false);
  });
  it("a send that throws reports the real network error (cause code), in the reply, GET and the log", async () => {
    const t = await setup();
    const dialer = (await t.app.inject({ method: "POST", url: "/api/admin/api-keys", payload: { name: "D", role: "salesperson", actsForAny: true }, cookies: t.ops })).json().key as string;
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }));
    const warn = vi.spyOn(t.deps.log, "warn");
    const r = await t.app.inject({ method: "PUT", url: "/api/dialer-link", headers: { "x-api-key": dialer }, payload: { url: URL_, token: "uicl_dialer_token_abcdef123456" } });
    expect(r.json()).toMatchObject({ ok: false, status: 0, error: "TypeError: fetch failed (UND_ERR_SOCKET other side closed)" });
    const g = (await t.app.inject({ method: "GET", url: "/api/dialer-link", headers: { "x-api-key": dialer } })).json();
    expect(g).toMatchObject({ lastStatus: 0, lastError: expect.stringMatching(/UND_ERR_SOCKET/) });
    expect(warn.mock.calls.some(([o]) => (o as { event?: string }).event === "dialer_send_failed" && /UND_ERR_SOCKET/.test(String((o as { error?: string }).error)))).toBe(true);
  });
});

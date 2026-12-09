import { afterEach, describe, expect, it, vi } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { buildDigest, digestTick, istDay } from "../../src/services/digest.js";

/** Manager digest (G23): settings, preview, "Send now", and the once-a-day send from 9:00 India time. */
const HOOK = "https://cliq.zoho.in/company/1/api/v2/channelsbyname/managers/message?zapikey=secretkey9876";

async function setup(now = "2026-03-02T05:30:00.000Z") { // Monday 11:00 India time
  const t = setupEnrichment({ now });
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "ops_1" } });
  const ops = { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  const put = (payload: object) => app.inject({ method: "PUT", url: "/api/admin/digest", payload, cookies: ops });
  const posts: Array<{ url: string; text: string }> = [];
  let answer = 200;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    posts.push({ url: String(url), text: JSON.parse(String(init?.body)).text });
    return new Response(answer < 300 ? "" : "no", { status: answer });
  });
  return { ...t, app, ops, put, posts, setAnswer: (s: number) => { answer = s; } };
}
afterEach(() => vi.restoreAllMocks());

describe("manager digest settings", () => {
  it("saves the channel address without ever showing or auditing it in full; switch needs an address", async () => {
    const t = await setup();
    expect((await t.app.inject({ method: "GET", url: "/api/admin/digest", cookies: t.ops })).json()).toMatchObject({ url: { set: false }, enabled: false, hourIst: 9 });
    expect((await t.put({ enabled: true })).statusCode).toBe(400);
    expect((await t.put({ url: "http://cliq.zoho.in/x" })).statusCode).toBe(400);
    const ok = await t.put({ url: HOOK });
    expect(ok.json()).toMatchObject({ url: { set: true, host: "cliq.zoho.in", hint: "9876" }, enabled: false });
    expect(ok.body).not.toContain("secretkey");
    expect((await t.put({ enabled: true })).json().enabled).toBe(true);
    expect((await t.put({ url: null })).json()).toMatchObject({ url: { set: false }, enabled: false });
    const audit = JSON.stringify(await t.deps.stores.audit.forRecord({ type: "digest", id: "manager" } as never));
    expect(audit).toContain("switched on");
    expect(audit).not.toContain("secretkey");
    // Nor does the activity log keep the address, whether the save worked or was refused.
    await t.put({ url: "http://bad.example.com/x?zapikey=secretkey1111" });
    const act = await t.app.inject({ method: "GET", url: "/api/activity?limit=50", cookies: t.ops });
    expect(act.statusCode).toBe(200);
    expect(act.body).not.toContain("secretkey");
    // A salesperson cannot reach it.
    const rep = await t.app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "rep_1" } });
    expect((await t.app.inject({ method: "GET", url: "/api/admin/digest", cookies: { [SESSION_COOKIE]: rep.cookies.find((c) => c.name === SESSION_COOKIE)!.value } })).statusCode).toBe(403);
  });

  it("preview shows today's text without sending; Send now posts {text} and reports the answer", async () => {
    const t = await setup();
    const p = (await t.app.inject({ method: "GET", url: "/api/admin/digest/preview", cookies: t.ops })).json();
    expect(p).toMatchObject({ day: "2026-03-02", weekly: true });
    expect(p.text).toMatch(/^\*Sales OS daily digest: Mon 2 Mar\*/);
    expect(p.text).toContain("*Last week (23 Feb to 1 Mar)*");
    expect(t.posts).toHaveLength(0);
    expect((await t.app.inject({ method: "POST", url: "/api/admin/digest/send", cookies: t.ops })).statusCode).toBe(400);
    await t.put({ url: HOOK });
    t.setAnswer(500);
    const r = (await t.app.inject({ method: "POST", url: "/api/admin/digest/send", cookies: t.ops })).json();
    expect(r).toMatchObject({ ok: false, status: 500, error: "no" });
    expect(t.posts).toEqual([{ url: HOOK, text: p.text }]);
  });
});

describe("digest timing", () => {
  it("sends once a day from 9:00 India time; a restart does not post again; a failure is tried at most 3 times", async () => {
    const t = await setup("2026-03-03T03:00:00.000Z"); // Tuesday 08:30 India time
    await t.put({ url: HOOK }); await t.put({ enabled: true });
    expect(await digestTick(t.deps)).toEqual({ sent: false });
    t.clock.set("2026-03-03T03:35:00.000Z"); // 09:05
    t.setAnswer(503);
    for (let i = 0; i < 5; i++) await digestTick(t.deps);
    expect(t.posts).toHaveLength(3);
    // Next day: sent, then not again.
    t.setAnswer(200);
    t.clock.set("2026-03-04T03:31:00.000Z");
    expect(await digestTick(t.deps)).toEqual({ sent: true, ok: true });
    expect(await digestTick(t.deps)).toEqual({ sent: false });
    expect(t.posts).toHaveLength(4);
    expect(t.posts[3]!.text).not.toContain("Last week"); // Wednesday: daily part only
  });

  it("a manual Send now before 9:00 does not replace the scheduled digest; switched off sends nothing", async () => {
    const t = await setup("2026-03-03T02:00:00.000Z"); // 07:30 India time
    await t.put({ url: HOOK });
    await digestTick(t.deps);
    expect(t.posts).toHaveLength(0); // off
    await t.put({ enabled: true });
    await t.app.inject({ method: "POST", url: "/api/admin/digest/send", cookies: t.ops });
    t.clock.set("2026-03-03T03:40:00.000Z");
    expect(await digestTick(t.deps)).toEqual({ sent: true, ok: true });
    expect(t.posts).toHaveLength(2);
  });

  it("Send now after the scheduled digest does not make the scheduled one post again; a failed write cannot repeat it for ever", async () => {
    const t = await setup("2026-03-03T03:35:00.000Z"); // 09:05 India time
    await t.put({ url: HOOK }); await t.put({ enabled: true });
    expect(await digestTick(t.deps)).toEqual({ sent: true, ok: true });
    await t.app.inject({ method: "POST", url: "/api/admin/digest/send", cookies: t.ops });
    t.clock.advance(10 * 60_000);
    expect(await digestTick(t.deps)).toEqual({ sent: false });
    expect(t.posts).toHaveLength(2);
    // The result cannot be saved after the post: the attempt recorded before it still stops the repeats at 3.
    const t2 = await setup("2026-03-04T03:35:00.000Z");
    await t2.put({ url: HOOK }); await t2.put({ enabled: true });
    const set = t2.deps.stores.kv.set.bind(t2.deps.stores.kv);
    let n = 0;
    t2.deps.stores.kv.set = async (k, v) => { if (k === "digest:last" && ++n % 2 === 0) throw new Error("kv down"); return set(k, v); };
    for (let i = 0; i < 8; i++) { t2.clock.advance(3 * 60_000); await digestTick(t2.deps); }
    expect(t2.posts.length).toBeLessThanOrEqual(3);
  });

  it("a send under way (another instance) is left alone for 2 minutes", async () => {
    const t = await setup("2026-03-03T03:35:00.000Z");
    await t.put({ url: HOOK }); await t.put({ enabled: true });
    await t.deps.stores.kv.set("digest:last", JSON.stringify({ day: "2026-03-03", at: t.clock.now().toISOString(), ok: false, status: 0, tries: 1, sending: true }));
    expect(await digestTick(t.deps)).toEqual({ sent: false });
    t.clock.advance(3 * 60_000);
    expect(await digestTick(t.deps)).toEqual({ sent: true, ok: true });
  });

  it("asks for last month's ad spend in the first days of a month, only once spend has been used and last month has none", async () => {
    const t = await setup("2026-03-03T04:00:00.000Z"); // 3 March
    expect((await buildDigest(t.deps)).text).not.toContain("Ad spend");
    await t.deps.stores.kv.set("adspend:used", "1");
    expect((await buildDigest(t.deps)).text).toContain("Ad spend for February is not entered yet");
    await t.deps.stores.kv.set("adspend:2026-02", JSON.stringify({ campaign: { a: 1 }, source: {}, utm: {} }));
    expect((await buildDigest(t.deps)).text).not.toContain("Ad spend");
    t.clock.set("2026-03-10T04:00:00.000Z"); // after the 5th
    await t.deps.stores.kv.set("adspend:2026-02", "");
    expect((await buildDigest(t.deps)).text).not.toContain("Ad spend");
  });

  it("India day boundaries: 23:59 UTC is the next India day", () => {
    expect(istDay(new Date("2026-03-02T18:29:00Z"))).toBe("2026-03-02");
    expect(istDay(new Date("2026-03-02T18:31:00Z"))).toBe("2026-03-03");
  });

  it("research numbers from yesterday appear; lines with no data are left out", async () => {
    const t = await setup("2026-03-03T04:00:00.000Z");
    const empty = await buildDigest(t.deps);
    expect(empty.text).not.toContain("Researched yesterday");
    t.clock.set("2026-03-02T06:00:00.000Z"); // yesterday, India time
    const { record } = await t.deps.stores.research.create({ zohoLeadId: "L1", requestKey: "k1", reason: "new", day: "2026-03-02", status: "requested" });
    await t.deps.stores.research.complete(record.id, { status: "done", data: { company: { found: true } } as never,
      gate: { outcome: "pass", reasons: [], priority: "P1", evaluatedAt: "2026-03-02T06:00:00Z" } as never });
    t.clock.set("2026-03-03T04:00:00.000Z");
    const d = await buildDigest(t.deps);
    expect(d.text).toMatch(/Researched yesterday: 1 passed \(Tier A 1\), 0 held/);
  });
});

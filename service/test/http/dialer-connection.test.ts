import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { loadAll, loadConfig, saveConfig } from "../../src/services/allocation.js";
import { parseOutcome } from "../../src/core/allocation.js";
import { API_KEY_TEAM_FACTOR } from "../../src/http/api-key-auth.js";
import { dialerHealth } from "../../src/services/dialer-health.js";

/** The dialer connection: the outcome that comes with a call log, the calls-a-minute limit per person, and the Admin health panel. */
async function setup() {
  const t = setupEnrichment({ env: { DIALER_WEBHOOK_SECRET: "s3cret", ALLOWED_EMAIL_DOMAINS: "example.com" } });
  const l1 = t.crm.addLead({ id: "L1", firstName: "Asha", lastName: "One", company: "Acme", phone: "+91 12345 67890", ownerId: "rep_1", createdAt: "2026-11-20T00:00:00.000Z" } as never);
  const l2 = t.crm.addLead({ id: "L2", firstName: "Bo", lastName: "Two", company: "Beta", phone: "+91 99999 11111", ownerId: "rep_2", createdAt: "2026-11-20T00:00:00.000Z" } as never);
  await t.deps.stores.leadMirror!.upsertMany([l1, l2] as never, "2026-11-22T00:00:00.000Z");
  const cfg = await loadConfig(t.deps);
  cfg.workHours = { days: [0, 1, 2, 3, 4, 5, 6], startHour: 0, endHour: 24 }; // always working time, so the silence checks do not depend on the test clock
  cfg.reps = [{ ...cfg.reps[0]!, key: "r1", name: "Riya", email: "rep1@example.com" }, { ...cfg.reps[0]!, key: "r2", name: "Sam", email: "rep2@example.com" }];
  await saveConfig(t.deps, cfg);
  const asg = { tier: "A", leadType: "form", rowId: null, slaDueAt: "2026-11-20T01:00:00Z", reassignAt: "2026-11-20T02:00:00Z", missedBy: [], warned: {}, overrides: 0, calls: [], log: [] };
  await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({ L1: { ...asg, leadId: "L1", rep: "r1", assignedAt: "2026-11-20T00:00:00Z" } }));
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "ops_1" } });
  const ops = { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  const key = async (body: object) => (await app.inject({ method: "POST", url: "/api/admin/api-keys", payload: body, cookies: ops })).json().key as string;
  const log = (payload: object) => app.inject({ method: "POST", url: "/webhooks/dialer", headers: { "x-dialer-secret": "s3cret" }, payload });
  const health = async () => (await app.inject({ method: "GET", url: "/api/admin/dialer-link/health", cookies: ops })).json();
  const as = (k: string, person: string, url = "/api/allocation/mine") => app.inject({ method: "GET", url, headers: { "x-api-key": k, "x-act-as": person } });
  return { ...t, app, ops, key, log, health, as };
}

describe("parseOutcome", () => {
  it("takes our words and the dialer's, in any case, with spaces, dashes or underscores", () => {
    expect(["connected", "Interested", "No answer", "no-answer", "NO_ANSWER", "Call back", "callback", "Not interested", "not_fit", "Wrong number"].map(parseOutcome))
      .toEqual(["connected", "connected", "no_answer", "no_answer", "no_answer", "callback", "callback", "not_fit", "not_fit", "wrong_number"]);
    expect([parseOutcome("maybe"), parseOutcome(""), parseOutcome(undefined), parseOutcome(3)]).toEqual([null, null, null, null]);
    // Words every object has are not outcomes.
    expect(["constructor", "Constructor", "toString", "__proto__", "hasOwnProperty"].map(parseOutcome)).toEqual([null, null, null, null, null]);
  });
});

describe("dialer call log with an outcome", () => {
  const phone = "+91 12345 67890";

  it("logs the call and sets the outcome in one step, without asking the rep for it again", async () => {
    const t = await setup();
    const res = await t.log({ phone, callId: "d1", durationSec: 120, rep: "r1", startedAt: "2026-12-09T05:00:00Z", outcome: "Interested" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, leadId: "L1", outcome: "connected" });
    const a = (await loadAll(t.deps)).L1!;
    expect(a).toMatchObject({ outcome: "connected", outcomePending: false });
    expect(a.calls).toHaveLength(1);
    expect(a.calls[0]).toMatchObject({ id: "d1", durationSec: 120, outcome: "connected", source: "dialer" });
    expect(a.log.filter((e) => e.kind === "outcome")).toMatchObject([{ by: "r1", detail: "connected" }]);
  });

  it("without an outcome it works as before: the rep is asked for one", async () => {
    const t = await setup();
    const res = await t.log({ phone, callId: "d1", rep: "r1" });
    expect(res.json()).toEqual({ ok: true, leadId: "L1" });
    expect((await loadAll(t.deps)).L1).toMatchObject({ outcomePending: true });
  });

  it("a callback needs a time; without one the call is still logged and the answer says why", async () => {
    const t = await setup();
    const bad = await t.log({ phone, callId: "d1", rep: "r1", outcome: "Call back" });
    expect(bad.statusCode).toBe(200);
    expect(bad.json()).toEqual({ ok: true, leadId: "L1", outcomeError: "callback_time_required" });
    let a = (await loadAll(t.deps)).L1!;
    expect(a.calls).toHaveLength(1);
    expect(a).toMatchObject({ outcomePending: true });
    expect(a.outcome).toBeUndefined();
    // The same call sent again with the time sets it.
    const good = await t.log({ phone, callId: "d1", rep: "r1", outcome: "Call back", callbackAt: "2026-12-10T06:30:00+05:30" });
    expect(good.json()).toEqual({ ok: true, leadId: "L1", outcome: "callback" });
    a = (await loadAll(t.deps)).L1!;
    expect(a.calls).toHaveLength(1);
    expect(a).toMatchObject({ outcome: "callback", callbackAt: "2026-12-10T01:00:00.000Z", outcomePending: false });
  });

  it("a word it does not know never loses the call", async () => {
    const t = await setup();
    const res = await t.log({ phone, callId: "d1", rep: "r1", outcome: "maybe" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, leadId: "L1", outcomeError: "unknown_outcome" });
    expect((await loadAll(t.deps)).L1!.calls).toHaveLength(1);
    // "constructor" is a word every object has: still not an outcome, and nothing on the lead changes.
    const proto = await t.log({ phone, callId: "d2", rep: "r1", outcome: "constructor" });
    expect(proto.json()).toEqual({ ok: true, leadId: "L1", outcomeError: "unknown_outcome" });
    const a = (await loadAll(t.deps)).L1!;
    expect(a.outcome).toBeUndefined();
    expect(a.log.filter((e) => e.kind === "outcome")).toEqual([]);
  });

  it("a call's outcome is set once: a retried log never undoes a change made later in Sales OS", async () => {
    const t = await setup();
    const k = await t.key({ name: "Dialer", role: "salesperson", actsForAny: true });
    await t.log({ phone, callId: "d1", rep: "r1", outcome: "Interested" });
    const change = await t.app.inject({ method: "POST", url: "/api/allocation/lead/L1/outcome", headers: { "x-api-key": k, "x-act-as": "rep1@example.com" },
      payload: { outcome: "callback", callbackAt: "2026-12-10T06:30:00+05:30" } });
    expect(change.statusCode).toBe(200);
    // The dialer retries the same call log.
    const again = await t.log({ phone, callId: "d1", rep: "r1", outcome: "Interested" });
    expect(again.json()).toEqual({ ok: true, leadId: "L1", outcome: "callback", outcomeError: "outcome_already_set" });
    const a = (await loadAll(t.deps)).L1!;
    expect(a).toMatchObject({ outcome: "callback", callbackAt: "2026-12-10T01:00:00.000Z", outcomePending: false });
    expect(a.log.filter((e) => e.kind === "outcome").map((e) => e.detail.split(" ")[0])).toEqual(["connected", "callback"]);
    // The same outcome again is just a retry: no complaint, nothing new.
    const same = await t.log({ phone, callId: "d1", rep: "r1", outcome: "callback", callbackAt: "2026-12-11T06:30:00+05:30" });
    expect(same.json()).toEqual({ ok: true, leadId: "L1", outcome: "callback" });
    expect((await loadAll(t.deps)).L1!.callbackAt).toBe("2026-12-10T01:00:00.000Z");
  });

  it("a start time in the future (a local time sent without its zone) counts as now, so later calls are still the newest", async () => {
    const t = await setup();
    await t.log({ phone, callId: "d1", rep: "r1", startedAt: "2030-01-01T00:00:00Z", outcome: "Interested" });
    expect((await loadAll(t.deps)).L1!.calls[0]!.at).toBe(t.clock.now().toISOString());
    t.clock.advance(60_000);
    await t.log({ phone, callId: "d2", rep: "r1", outcome: "Not interested" });
    expect((await loadAll(t.deps)).L1).toMatchObject({ outcome: "not_fit", closed: true });
  });

  it("not interested closes the lead, as picking it in Sales OS does", async () => {
    const t = await setup();
    await t.log({ phone, callId: "d1", rep: "r1", outcome: "Not interested" });
    expect((await loadAll(t.deps)).L1).toMatchObject({ outcome: "not_fit", closed: true, closedReason: "rep", outcomePending: false });
  });

  it("sending the same call log again changes nothing", async () => {
    const t = await setup();
    const body = { phone, callId: "d1", rep: "r1", durationSec: 60, outcome: "connected" };
    await t.log(body);
    await t.log(body);
    const a = (await loadAll(t.deps)).L1!;
    expect(a.calls).toHaveLength(1);
    expect(a.log.filter((e) => e.kind === "outcome")).toHaveLength(1);
  });

  it("a late log of an older call never overwrites the outcome of a newer one", async () => {
    const t = await setup();
    t.clock.set("2026-12-09T12:00:00Z");
    await t.log({ phone, callId: "new", rep: "r1", startedAt: "2026-12-09T06:00:00Z", outcome: "no_answer" });
    await t.log({ phone, callId: "old", rep: "r1", startedAt: "2026-12-09T05:00:00Z", outcome: "Not interested" });
    const a = (await loadAll(t.deps)).L1!;
    expect(a).toMatchObject({ outcome: "no_answer", outcomePending: false });
    expect(a.closed).toBeFalsy();
    expect(a.calls.map((c) => [c.id, c.outcome])).toEqual([["new", "no_answer"], ["old", "not_fit"]]);
  });
});

describe("outcome for one exact call, and moving a callback (dialer API)", () => {
  const phone = "+91 12345 67890";
  async function two() {
    const t = await setup();
    const k = await t.key({ name: "Dialer", role: "salesperson", actsForAny: true });
    const post = (url: string, payload: object, person = "rep1@example.com") => t.app.inject({ method: "POST", url, headers: { "x-api-key": k, "x-act-as": person }, payload });
    t.clock.set("2026-12-09T12:00:00Z");
    await t.log({ phone, callId: "d1", rep: "r1", startedAt: "2026-12-09T05:00:00Z", outcome: "no_answer" });
    await t.log({ phone, callId: "d2", rep: "r1", startedAt: "2026-12-09T06:00:00Z", outcome: "no_answer" });
    return { ...t, post, k };
  }

  it("callId on an earlier call changes that call only; the lead keeps its newest call's outcome", async () => {
    const t = await two();
    const r = await t.post("/api/allocation/lead/L1/outcome", { outcome: "connected", callId: "d1" });
    expect(r.statusCode).toBe(200);
    const a = (await loadAll(t.deps)).L1!;
    expect(a.outcome).toBe("no_answer");
    expect(a.calls.map((c) => [c.id, c.outcome])).toEqual([["d1", "connected"], ["d2", "no_answer"]]);
    expect(a.log.at(-1)).toMatchObject({ kind: "outcome", detail: "connected (earlier call 2026-12-09T05:00:00.000Z)" });
  });

  it("callId on the newest call sets the lead too, and sending it again overwrites", async () => {
    const t = await two();
    await t.post("/api/allocation/lead/L1/outcome", { outcome: "connected", callId: "d2" });
    await t.post("/api/allocation/lead/L1/outcome", { outcome: "callback", callbackAt: "2026-12-10T06:30:00+05:30", callId: "d2" });
    const a = (await loadAll(t.deps)).L1!;
    expect(a).toMatchObject({ outcome: "callback", callbackAt: "2026-12-10T01:00:00.000Z" });
    expect(a.calls.map((c) => [c.id, c.outcome])).toEqual([["d1", "no_answer"], ["d2", "callback"]]);
  });

  it("an unknown callId is 409 unknown_call (send the call log first); a bad one is 400; nothing changes", async () => {
    const t = await two();
    const r = await t.post("/api/allocation/lead/L1/outcome", { outcome: "connected", callId: "nope" });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ error: "unknown_call" });
    expect((await t.post("/api/allocation/lead/L1/outcome", { outcome: "connected", callId: " " })).statusCode).toBe(400);
    expect((await t.post("/api/allocation/lead/L1/outcome", { outcome: "connected", callId: 5 })).json()).toMatchObject({ error: "unknown_call" });
    expect((await loadAll(t.deps)).L1!.outcome).toBe("no_answer");
  });

  it("without callId the newest call by time gets the outcome, even when an older call's log came in last", async () => {
    const t = await setup();
    const k = await t.key({ name: "Dialer", role: "salesperson", actsForAny: true });
    t.clock.set("2026-12-09T12:00:00Z");
    await t.log({ phone, callId: "new", rep: "r1", startedAt: "2026-12-09T06:00:00Z" });
    await t.log({ phone, callId: "old", rep: "r1", startedAt: "2026-12-09T05:00:00Z" });
    await t.app.inject({ method: "POST", url: "/api/allocation/lead/L1/outcome", headers: { "x-api-key": k, "x-act-as": "rep1@example.com" }, payload: { outcome: "connected" } });
    expect((await loadAll(t.deps)).L1!.calls.map((c) => [c.id, c.outcome])).toEqual([["new", "connected"], ["old", undefined]]);
  });

  it("a number callId matches the call log that sent the same number", async () => {
    const t = await setup();
    const k = await t.key({ name: "Dialer", role: "salesperson", actsForAny: true });
    t.clock.set("2026-12-09T12:00:00Z");
    await t.log({ phone, callId: "123", rep: "r1", startedAt: "2026-12-09T05:00:00Z" });
    const r = await t.app.inject({ method: "POST", url: "/api/allocation/lead/L1/outcome", headers: { "x-api-key": k, "x-act-as": "rep1@example.com" }, payload: { outcome: "connected", callId: 123 } });
    expect(r.statusCode).toBe(200);
    expect((await loadAll(t.deps)).L1!.calls[0]!.outcome).toBe("connected");
  });

  it("an outcome for a late older call frees the rep once the newest call has one too", async () => {
    const t = await setup();
    const k = await t.key({ name: "Dialer", role: "salesperson", actsForAny: true });
    t.clock.set("2026-12-09T12:00:00Z");
    await t.log({ phone, callId: "new", rep: "r1", startedAt: "2026-12-09T06:00:00Z", outcome: "no_answer" });
    await t.log({ phone, callId: "old", rep: "r1", startedAt: "2026-12-09T05:00:00Z" });
    expect((await loadAll(t.deps)).L1!.outcomePending).toBe(true);
    await t.app.inject({ method: "POST", url: "/api/allocation/lead/L1/outcome", headers: { "x-api-key": k, "x-act-as": "rep1@example.com" }, payload: { outcome: "connected", callId: "old" } });
    expect((await loadAll(t.deps)).L1!).toMatchObject({ outcome: "no_answer", outcomePending: false });
  });

  it("changing a rep's own wrong number to another outcome opens the lead again", async () => {
    const t = await two();
    await t.post("/api/allocation/lead/L1/outcome", { outcome: "wrong_number", callId: "d2" });
    expect((await loadAll(t.deps)).L1!).toMatchObject({ closed: true, closedReason: "rep" });
    expect((await t.post("/api/allocation/lead/L1/outcome", { outcome: "connected", callId: "d2" })).statusCode).toBe(200);
    const a = (await loadAll(t.deps)).L1!;
    expect(a).toMatchObject({ outcome: "connected", closed: false });
    expect(a.closedReason).toBeUndefined();
  });

  it("a callback time must carry its zone: a bare local time, a lone number or a non-text value is 400", async () => {
    const t = await two();
    for (const callbackAt of ["2026-12-10T11:00:00", "2", "2026-12-10"]) {
      expect((await t.post("/api/allocation/lead/L1/outcome", { outcome: "callback", callbackAt })).statusCode).toBe(400);
    }
    expect((await t.post("/api/allocation/lead/L1/outcome", { outcome: "callback", callbackAt: 123 })).statusCode).toBe(400);
    expect((await t.post("/api/allocation/lead/L1/outcome", { outcome: "callback", callbackAt: "2026-12-10T11:00:00Z" })).statusCode).toBe(200);
    expect((await t.post("/api/allocation/lead/L1/callback", { callbackAt: "2026-12-11T10:00:00" })).statusCode).toBe(400);
    expect((await t.post("/api/allocation/lead/L1/callback", { callbackAt: "2026-12-11T10:00+0530" })).statusCode).toBe(200);
    expect((await loadAll(t.deps)).L1!.callbackAt).toBe("2026-12-11T04:30:00.000Z");
  });

  it("moves and clears a callback without logging a call", async () => {
    const t = await two();
    await t.post("/api/allocation/lead/L1/outcome", { outcome: "callback", callbackAt: "2026-12-10T06:30:00+05:30" });
    const moved = await t.post("/api/allocation/lead/L1/callback", { callbackAt: "2026-12-11T10:00:00+05:30" });
    expect(moved.statusCode).toBe(200);
    let a = (await loadAll(t.deps)).L1!;
    expect(a).toMatchObject({ outcome: "callback", callbackAt: "2026-12-11T04:30:00.000Z" });
    expect(a.calls).toHaveLength(2);
    const mine = (await t.as(t.k, "rep1@example.com")).json();
    expect(mine.callbacks.map((c: { leadId: string }) => c.leadId)).toEqual(["L1"]);
    expect((await t.post("/api/allocation/lead/L1/callback", { callbackAt: null })).statusCode).toBe(200);
    a = (await loadAll(t.deps)).L1!;
    expect(a.callbackAt).toBeUndefined();
    expect(a.log.slice(-2).map((e) => e.detail)).toEqual(["callback moved to 2026-12-11T04:30:00.000Z", "callback cleared"]);
  });

  it("refuses a lead that is not a callback (409), a bad time (400), another rep (403) and a missing body (400)", async () => {
    const t = await two();
    const notCb = await t.post("/api/allocation/lead/L1/callback", { callbackAt: "2026-12-11T10:00:00+05:30" });
    expect(notCb.statusCode).toBe(409);
    expect(notCb.json()).toMatchObject({ error: "not_a_callback" });
    await t.post("/api/allocation/lead/L1/outcome", { outcome: "callback", callbackAt: "2026-12-10T06:30:00+05:30" });
    expect((await t.post("/api/allocation/lead/L1/callback", { callbackAt: "soon" })).statusCode).toBe(400);
    expect((await t.post("/api/allocation/lead/L1/callback", {})).statusCode).toBe(400);
    expect((await t.post("/api/allocation/lead/L1/callback", { callbackAt: null }, "rep2@example.com")).statusCode).toBe(403);
    expect((await loadAll(t.deps)).L1!.callbackAt).toBe("2026-12-10T01:00:00.000Z");
  });
});

describe("calls a minute for a key that acts for anyone", () => {
  it("each person has their own limit: one busy app is refused alone, and the refusal is logged for that person", async () => {
    const t = await setup();
    const k = await t.key({ name: "Dialer", role: "salesperson", actsForAny: true, ratePerMin: 2 });
    expect((await t.as(k, "rep1@example.com")).statusCode).toBe(200);
    expect((await t.as(k, "rep1@example.com")).statusCode).toBe(200);
    const refused = await t.as(k, "rep1@example.com");
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ error: "rate_limited", limit: "person", message: "This key may make 2 calls a minute for each person" });
    expect(Number(refused.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect((await t.as(k, "rep2@example.com")).statusCode).toBe(200);
    expect((await t.as(k, "rep2@example.com")).statusCode).toBe(200);
    const rows = await t.deps.stores.apiKeys!.listLog({ status: 429 });
    expect(rows.map((r) => r.actedAs)).toEqual(["rep1@example.com"]);
  });

  it("one app that keeps asking after it is refused cannot use up the calls of the others", async () => {
    const t = await setup();
    const k = await t.key({ name: "Dialer", role: "salesperson", actsForAny: true, ratePerMin: 2 });
    for (let i = 0; i < 2; i++) expect((await t.as(k, "rep1@example.com")).statusCode).toBe(200);
    // More refused calls than the whole key may make in a minute (2 x 20): they must not count against the key.
    for (let i = 0; i < 3 * API_KEY_TEAM_FACTOR; i++) expect((await t.as(k, "rep1@example.com")).statusCode).toBe(429);
    for (let i = 0; i < 2; i++) expect((await t.as(k, "rep2@example.com")).statusCode).toBe(200);
  });

  it("a call that names nobody (or a bad name) does not shrink the whole key's ceiling", async () => {
    const t = await setup();
    const k = await t.key({ name: "Dialer", role: "manager", actsForAny: true, ratePerMin: 2 });
    expect((await t.app.inject({ method: "GET", url: "/api/me", headers: { "x-api-key": k } })).statusCode).toBe(200);
    for (let i = 0; i < 2 * API_KEY_TEAM_FACTOR; i++) expect((await t.as(k, `person${i}@example.com`, "/api/me")).statusCode).toBe(200);
    expect((await t.as(k, "one-more@example.com", "/api/me")).statusCode).toBe(429);
  });

  it("a stolen key cannot get past the limit by making up names: the whole key has a ceiling", async () => {
    const t = await setup();
    const k = await t.key({ name: "Dialer", role: "salesperson", actsForAny: true, ratePerMin: 2 });
    const ceiling = 2 * API_KEY_TEAM_FACTOR;
    for (let i = 0; i < ceiling; i++) expect((await t.as(k, `person${i}@example.com`, "/api/me")).statusCode).toBe(200);
    const refused = await t.as(k, "one-more@example.com", "/api/me");
    expect(refused.statusCode).toBe(429);
    // The whole key is refused, not this one person: a dialer stops its pass instead of skipping one rep.
    expect(refused.json()).toMatchObject({ error: "rate_limited", limit: "key", message: `This key may make ${ceiling} calls a minute for everyone together` });
  });

  it("any other key keeps one limit for the whole key", async () => {
    const t = await setup();
    const k = await t.key({ name: "Zapier", role: "manager", ratePerMin: 1 });
    const me = () => t.app.inject({ method: "GET", url: "/api/me", headers: { "x-api-key": k } });
    expect((await me()).statusCode).toBe(200);
    const refused = await me();
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ error: "rate_limited", limit: "key", message: "This key may make 1 calls a minute" });
  });
});

describe("GET /api/admin/dialer-link/health", () => {
  it("only an ops admin sees it", async () => {
    const t = await setup();
    const k = await t.key({ name: "Mgr", role: "manager" });
    expect((await t.app.inject({ method: "GET", url: "/api/admin/dialer-link/health", headers: { "x-api-key": k } })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: "/api/admin/dialer-link/health" })).statusCode).toBe(401);
  });

  it("says when there is no dialer key yet", async () => {
    const t = await setup();
    const h = await t.health();
    expect(h).toMatchObject({ status: "off", keys: [], hours: 24 });
    expect(h.warnings[0]).toContain("No dialer key yet");
  });

  it("counts what the dialer did in the last day and warns about refusals and unknown people", async () => {
    const t = await setup();
    const k = await t.key({ name: "UIC Dialer", role: "salesperson", actsForAny: true, ratePerMin: 3 });
    await t.app.inject({ method: "PUT", url: "/api/admin/dialer-link", payload: { url: "https://calls.example.com/events", token: "t".repeat(24), enabled: true }, cookies: t.ops });
    await t.app.inject({ method: "POST", url: "/api/allocation/lead/L1/outcome", headers: { "x-api-key": k, "x-act-as": "rep1@example.com" }, payload: { outcome: "connected" } });
    await t.as(k, "rep1@example.com"); await t.as(k, "rep1@example.com"); await t.as(k, "rep1@example.com"); // third: over 3 a minute for rep1
    await t.as(k, "rep2@example.com");
    await t.as(k, "stranger@gmail.com"); await t.as(k, "stranger@gmail.com"); // domain not allowed: 403
    await t.app.inject({ method: "POST", url: "/webhooks/dialer", headers: { "x-api-key": k }, payload: { phone: "1234567890", callId: "c1", rep: "r1", durationSec: 30 } });
    await t.log({ phone: "1234567890", callId: "c2", rep: "r1", durationSec: 5 }); // with the secret, not the key: not counted
    await t.app.inject({ method: "POST", url: "/webhooks/dialer", headers: { "x-api-key": k }, payload: { phone: "9999999999", callId: "c3", rep: "r1", durationSec: 9 } }); // not a lead: skipped, not refused

    const h = await t.health();
    expect(h.status).toBe("check");
    expect(h.keys).toEqual(["UIC Dialer"]);
    expect(h.link.enabled).toBe(true);
    expect(h.asked).toMatchObject({ people: 2, calls: 3 });
    expect(h.asked.lastAt).toBe(t.clock.now().toISOString());
    expect(h.callLogs.calls).toBe(1);
    expect(h.outcomes.calls).toBe(1);
    expect(h.refused).toEqual({ total: 3, rateLimited: 1, people: [{ who: "stranger@gmail.com", calls: 2 }], other: [] });
    expect(h.notLeads).toBe(1);
    expect(h.warnings).toEqual([ // one call over the limit is normal: no warning
      "stranger@gmail.com was refused 2 times: that email is not allowed in Sales OS, or the person was removed. Add them, or have the dialer skip them.",
    ]);
  });

  it("a refusal on a lead is not blamed on the person's email, and the refused total counts everyone", async () => {
    const t = await setup();
    const k = await t.key({ name: "UIC Dialer", role: "salesperson", actsForAny: true });
    await t.as(k, "rep1@example.com");
    // rep1 tries to call a lead that belongs to rep2: refused, but rep1 is a perfectly good Sales OS person.
    const call = await t.app.inject({ method: "POST", url: "/api/allocation/lead/L2/call", headers: { "x-api-key": k, "x-act-as": "rep1@example.com" } });
    expect(call.statusCode).toBe(403);
    // Six strangers asked for their leads and were refused: only the five busiest are named, all six are counted.
    for (let i = 1; i <= 6; i++) for (let n = 0; n < i; n++) await t.as(k, `stranger${i}@gmail.com`);
    const h = await t.health();
    expect(h.refused.total).toBe(1 + 21);
    expect(h.refused.people.map((p: { who: string }) => p.who)).toEqual(["stranger6@gmail.com", "stranger5@gmail.com", "stranger4@gmail.com", "stranger3@gmail.com", "stranger2@gmail.com"]);
    expect(h.refused.other).toEqual([{ status: 403, method: "POST", route: "/api/allocation/lead/:id/call", calls: 1 }]);
    expect(h.warnings.join(" ")).not.toContain("rep1@example.com");
  });

  it("silence only counts in working time: not a warning on a Monday morning after a Saturday-evening ask", async () => {
    const t = await setup();
    await t.key({ name: "UIC Dialer", role: "salesperson", actsForAny: true });
    const cfg = await loadConfig(t.deps);
    cfg.workHours = { days: [1, 2, 3, 4, 5, 6], startHour: 10, endHour: 19 }; // Monday to Saturday, 10:00 to 19:00 India time
    await saveConfig(t.deps, cfg);
    t.clock.set("2026-12-14T04:25:00Z"); // Monday 09:55 India time: the last 24 hours held no working time
    expect((await dialerHealth(t.deps)).warnings.join(" ")).not.toContain("not asked");
    t.clock.set("2026-12-12T08:30:00Z"); // Saturday 14:00: five working hours of silence
    expect((await dialerHealth(t.deps)).warnings).toContain("The dialer has not asked for leads in the last 24 hours.");
  });

  it("is ok when the dialer is asking, nothing is refused and updates are on; counts leads waiting for an outcome", async () => {
    const t = await setup();
    const k = await t.key({ name: "UIC Dialer", role: "salesperson", actsForAny: true });
    await t.app.inject({ method: "PUT", url: "/api/admin/dialer-link", payload: { url: "https://calls.example.com/events", token: "t".repeat(24), enabled: true }, cookies: t.ops });
    await t.as(k, "rep1@example.com");
    await t.log({ phone: "1234567890", callId: "c1", rep: "r1", durationSec: 30 }); // no outcome: the rep still has to pick one
    const h = await t.health();
    expect(h).toMatchObject({ status: "ok", warnings: [], pendingOutcomes: 1, refused: { total: 0, rateLimited: 0, people: [], other: [] } });
  });

  it("warns when updates are off, and when the dialer has not asked for leads in the last day", async () => {
    const t = await setup();
    const k = await t.key({ name: "UIC Dialer", role: "salesperson", actsForAny: true });
    expect((await t.health()).warnings).toEqual([
      "Instant updates are off, so a rep sees a new lead only when the dialer next asks.",
      "The dialer has not asked for leads in the last 24 hours.",
    ]);
    await t.as(k, "rep1@example.com");
    expect((await t.health()).warnings).toEqual(["Instant updates are off, so a rep sees a new lead only when the dialer next asks."]);
  });

  it("a revoked key is not the dialer's key any more", async () => {
    const t = await setup();
    const k = await t.key({ name: "UIC Dialer", role: "salesperson", actsForAny: true });
    const id = (await t.deps.stores.apiKeys!.list())[0]!.id;
    await t.app.inject({ method: "POST", url: `/api/admin/api-keys/${id}/revoke`, cookies: t.ops });
    expect(k).toBeTruthy();
    expect(await t.health()).toMatchObject({ status: "off", keys: [] });
  });
});

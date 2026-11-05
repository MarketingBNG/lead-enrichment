/** Regressions for the security (#13-#15) and correctness-spec (#16-#20) findings. */
import { describe, expect, it } from "vitest";
import { EnvConfig, DEFAULT_SESSION_SECRET } from "../../src/config/schema.js";
import { buildServer } from "../../src/http/server.js";
import { signSession, SESSION_COOKIE } from "../../src/http/session.js";
import { createZohoCrm } from "../../src/adapters/zoho/crm.js";
import { checkNextAction } from "../../src/core/nextAction.js";
import { findStaleLeads } from "../../src/core/stale.js";
import { makeEvent } from "../../src/util/envelope.js";
import type { NextAction } from "../../src/schemas/canonical.js";
import { makeTestDeps } from "../helpers/deps.js";
import { env as zEnv, fakeClock, json, mapping, mockFetch, policy, silentLog } from "../adapters/zoho/helpers.js";

describe("regression #13: no public session secret or dev-login on a deployed service", () => {
  it("refuses the default SESSION_SECRET and ENABLE_DEV_LOGIN outside localhost or in production", () => {
    expect(() => EnvConfig.parse({ PUBLIC_BASE_URL: "https://sales.example.com" })).toThrow(/SESSION_SECRET/);
    expect(() => EnvConfig.parse({ NODE_ENV: "production", SERVICE_SHARED_SECRET: "s".repeat(32) })).toThrow(/SESSION_SECRET/);
    expect(() => EnvConfig.parse({ NODE_ENV: "production", SERVICE_SHARED_SECRET: "s".repeat(32), SESSION_SECRET: "x".repeat(32), ENABLE_DEV_LOGIN: "true" })).toThrow(/ENABLE_DEV_LOGIN/);
    expect(() => EnvConfig.parse({ PUBLIC_BASE_URL: "https://sales.example.com", SESSION_SECRET: "x".repeat(32), ENABLE_DEV_LOGIN: "true" })).toThrow(/ENABLE_DEV_LOGIN/);
    expect(EnvConfig.parse({}).ENABLE_DEV_LOGIN).toBe(false);
    expect(EnvConfig.parse({ ENABLE_DEV_LOGIN: "false" }).ENABLE_DEV_LOGIN).toBe(false);
  });

  it("with NODE_ENV unset and no flag, dev-login is 404 and a cookie forged with the default secret is refused", async () => {
    const t = makeTestDeps({ env: { NODE_ENV: "development", ENABLE_DEV_LOGIN: "false" } });
    const app = buildServer(t.deps, { dispatcher: t.dispatcher });
    expect((await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "ops_1" } })).statusCode).toBe(404);
    const forged = signSession({ userId: "ops_1", role: "ops_admin", exp: t.clock.now().getTime() + 3_600_000 }, DEFAULT_SESSION_SECRET);
    expect((await app.inject({ method: "GET", url: "/api/ops/dead-letters", cookies: { [SESSION_COOKIE]: forged } })).statusCode).toBe(401);
  });
});

describe("regression #14: the console learns whether dev-login is enabled", () => {
  it("GET /auth/config reports devLogin only when the flag is on", async () => {
    const off = makeTestDeps({ env: { NODE_ENV: "development", ENABLE_DEV_LOGIN: "false" } });
    expect((await buildServer(off.deps, { dispatcher: off.dispatcher }).inject({ method: "GET", url: "/auth/config" })).json()).toEqual({ devLogin: false });
    const on = makeTestDeps();
    expect((await buildServer(on.deps, { dispatcher: on.dispatcher }).inject({ method: "GET", url: "/auth/config" })).json()).toEqual({ devLogin: true });
  });
});

describe("regression #15: transcript content follows policy.transcripts.viewerRoles", () => {
  it("ops_admin gets discovery_facts without summary, action items or verbatim quotes; a manager gets them", async () => {
    const t = makeTestDeps();
    const app = buildServer(t.deps, { dispatcher: t.dispatcher });
    const item = await t.deps.stores.reviews.create({
      kind: "discovery_facts", record: { type: "lead", id: "L1" }, assigneeId: "mgr_1", title: "facts",
      payload: {
        summary: "Customer said the close takes 15 days", actionItems: ["send pricing"],
        fields: [{ field: "problemStatement", value: "slow close", evidence: [{ quote: "our close takes 15 days", speaker: "CFO" }] }],
      },
      idempotencyKey: "df:1",
    });
    const login = async (userId: string) => {
      const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
      return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    };
    const ops = await login("ops_1");
    const list = (await app.inject({ method: "GET", url: "/api/reviews?kind=discovery_facts", cookies: ops })).json() as { payload: Record<string, unknown> }[];
    const detail = (await app.inject({ method: "GET", url: `/api/reviews/${item.id}`, cookies: ops })).json() as { item: { payload: Record<string, unknown> } };
    for (const p of [list[0]!.payload, detail.item.payload]) {
      expect(p.summary).toBeUndefined();
      expect(p.actionItems).toBeUndefined();
      expect(JSON.stringify(p)).not.toContain("our close takes 15 days");
    }
    const mgr = await login("mgr_1");
    const mdetail = (await app.inject({ method: "GET", url: `/api/reviews/${item.id}`, cookies: mgr })).json() as { item: { payload: Record<string, unknown> } };
    expect(mdetail.item.payload.summary).toBe("Customer said the close takes 15 days");
  });
});

function zoho(routes: Parameters<typeof mockFetch>[0]) {
  const mf = mockFetch(routes);
  const crm = createZohoCrm({ env: zEnv, mapping, policy, sla: { timezone: "Asia/Kolkata" }, clock: fakeClock("2026-11-05T20:00:00Z"), log: silentLog, fetch: mf.fetch, sleep: async () => {} });
  return { crm, mf };
}

describe("regression #16: lead conversion sends the mandatory Closing_Date", () => {
  it("sets the configured close-target field to today + defaultCloseDays in the business timezone", async () => {
    const { crm, mf } = zoho([[/actions\/convert/, () => json(200, { data: [{ code: "SUCCESS", status: "success", details: { Contacts: { id: "C1" }, Deals: { id: "D1" }, Accounts: { id: "A1" } } }] })]]);
    await crm.convertLead("L1", "Acme - Advisory");
    const body = mf.calls[0]!.body as { data: { Deals: Record<string, unknown> }[] };
    // 2026-11-05T20:00Z is 2026-11-06 01:30 IST; +30 days -> 2026-12-06.
    expect(body.data[0]!.Deals[mapping.opportunityFields.closeTarget as string]).toBe("2026-12-06");
  });
});

describe("regression #17: stale detection ignores Sales OS's own Modified_Time bumps", () => {
  it("a lead untouched by humans for 10 days is stale even if modified yesterday", () => {
    const t = makeTestDeps();
    const now = new Date("2026-03-12T05:30:00Z");
    const l = t.crm.addLead({
      lastName: "L", company: "C", status: "contacted", salesOsManaged: true, ownerId: "rep_1",
      lastContactedAt: "2026-03-02T05:30:00Z", modifiedAt: "2026-03-11T05:30:00Z",
    });
    const res = findStaleLeads([l], now, t.config.sla);
    expect(res).toHaveLength(1);
    expect(res[0]!.daysSinceActivity).toBe(10);
  });
});

describe("regression #18: task due dates use the business-timezone calendar day", () => {
  it("writes the IST date and reads a date-only due back as the end of that IST day", async () => {
    const { crm, mf } = zoho([
      [/POST .*\/Tasks/, () => json(201, { data: [{ code: "SUCCESS", status: "success", details: { id: "T1" } }] })],
      [/GET .*\/Leads\/L1\/Tasks/, () => json(200, { data: [{ id: "T1", Subject: "Follow up", Due_Date: "2026-11-06", Status: "Not Started", Description: "[discovery_follow_up] (system)" }] })],
    ]);
    const base = { subject: "Follow up", type: "discovery_follow_up", ownerId: "U1", linked: { type: "lead" as const, id: "L1" }, source: "system" as const };
    await crm.createTask({ ...base, dueAt: "2026-11-06T10:00:00.000Z" });
    await crm.createTask({ ...base, dueAt: "2026-11-06T20:00:00.000Z" }); // 01:30 IST on the 7th
    const posts = mf.calls.filter((c) => c.method === "POST").map((c) => (c.body as { data: Record<string, unknown>[] }).data[0]!.Due_Date);
    expect(posts).toEqual(["2026-11-06", "2026-11-07"]);
    const [task] = await crm.openTasks({ type: "lead", id: "L1" });
    expect(task!.dueAt).toBe("2026-11-06T18:29:59.000Z");
    // A followup scan at 00:15Z on the due date must not see it as due yet.
    expect(Date.parse(task!.dueAt) > Date.parse("2026-11-06T00:15:00Z")).toBe(true);
  });
});

describe("regression #19: an overdue task is not hidden by a later one", () => {
  it("checkNextAction reports overdue when any open task is past due", () => {
    const now = new Date("2026-03-10T00:00:00Z");
    const task = (id: string, dueAt: string): NextAction => ({ id, type: "follow_up", subject: id, dueAt, ownerId: "rep_1", status: "open", source: "system", linked: { type: "opportunity", id: "O1" } });
    const r = checkNextAction({}, [task("late", "2026-03-05T00:00:00Z"), task("future", "2026-04-10T00:00:00Z")], now);
    expect(r).toEqual({ ok: false, violation: "overdue", overdueHours: 120 });
  });
});

describe("regression #20: a new stale episode creates a new manager escalation", () => {
  it("a second manager-level stale event after new activity creates a second review", async () => {
    const t = makeTestDeps();
    const l = t.crm.addLead({ lastName: "L", company: "C", status: "contacted", salesOsManaged: true, ownerId: "rep_1", lastContactedAt: "2026-02-01T00:00:00Z" });
    const stale = (day: string) => makeEvent(t.deps, {
      type: "record.stale", source: "scheduler", object: { type: "lead", id: l.id }, key: `stale:lead:${l.id}:${day}`,
      data: { ref: { type: "lead", id: l.id }, daysSinceActivity: 30, level: "manager" },
    });
    await t.bus.publish(stale("2026-03-02"));
    await t.drain();
    const first = await t.deps.stores.reviews.list({ kind: "stale_escalation" });
    expect(first).toHaveLength(1);
    await t.deps.stores.reviews.decide(first[0]!.id, { status: "approved", by: "mgr_1" });

    // Same episode, next day: still one.
    await t.bus.publish(stale("2026-03-03"));
    await t.drain();
    expect(await t.deps.stores.reviews.list({ kind: "stale_escalation", status: "pending" })).toHaveLength(0);

    // The rep made contact, then went quiet again: a new episode.
    await t.crm.updateLead(l.id, { lastContactedAt: "2026-04-01T00:00:00Z" });
    await t.bus.publish(stale("2026-05-15"));
    await t.drain();
    expect(await t.deps.stores.reviews.list({ kind: "stale_escalation", status: "pending" })).toHaveLength(1);
  });
});

describe("regression #20 (episode key): Modified_Time bumps do not start a new episode", () => {
  it("a never-contacted lead modified by Sales OS between two stale events gets one escalation", async () => {
    const t = makeTestDeps();
    const l = t.crm.addLead({ lastName: "N", company: "C", status: "assigned", salesOsManaged: true, ownerId: "rep_1", enrichedAt: "2026-02-01T00:00:00Z", modifiedAt: "2026-02-02T00:00:00Z" });
    const stale = (day: string) => makeEvent(t.deps, {
      type: "record.stale", source: "scheduler", object: { type: "lead", id: l.id }, key: `stale:lead:${l.id}:${day}`,
      data: { ref: { type: "lead", id: l.id }, daysSinceActivity: 30, level: "manager" },
    });
    await t.bus.publish(stale("2026-03-02"));
    await t.drain();
    const [first] = await t.deps.stores.reviews.list({ kind: "stale_escalation" });
    await t.deps.stores.reviews.decide(first!.id, { status: "approved", by: "mgr_1" });
    await t.crm.updateLead(l.id, { nextAction: "Recovery", nextActionAt: "2026-03-04T00:00:00Z" }); // system write bumps modifiedAt
    await t.bus.publish(stale("2026-03-03"));
    await t.drain();
    expect(await t.deps.stores.reviews.list({ kind: "stale_escalation" })).toHaveLength(1);
  });
});

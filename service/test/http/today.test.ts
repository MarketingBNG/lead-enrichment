import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { tomorrowIst } from "../../src/http/routes/today.js";

function setup() {
  const t = setupEnrichment();
  t.crm.addLead({ id: "T1", lastName: "One", company: "A", ownerId: "rep_1", createdAt: "2026-11-16T17:30:00.000Z" } as never);
  t.crm.addLead({ id: "T2", lastName: "Two", company: "B", ownerId: "rep_2", createdAt: "2026-11-17T04:30:00.000Z" } as never);
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login };
}

describe("tomorrowIst", () => {
  it("is the next 00:00 in India time", () => {
    expect(tomorrowIst(new Date("2026-11-20T10:00:00Z"))).toBe("2026-11-20T18:30:00.000Z"); // 21 Nov 00:00 IST
    expect(tomorrowIst(new Date("2026-11-20T19:00:00Z"))).toBe("2026-11-21T18:30:00.000Z"); // already 21 Nov in IST
  });
});

describe("Today snooze", () => {
  it("snoozes until tomorrow, lists it, and brings it back", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    expect((await t.app.inject({ method: "GET", url: "/api/today/snoozes", cookies: rep })).json()).toEqual({ snoozed: {} });
    const r = await t.app.inject({ method: "POST", url: "/api/leads/T1/snooze", cookies: rep });
    expect(r.statusCode).toBe(200);
    const until = r.json().until as string;
    expect(Date.parse(until)).toBeGreaterThan(t.deps.clock.now().getTime());
    expect((await t.app.inject({ method: "GET", url: "/api/today/snoozes", cookies: rep })).json().snoozed).toEqual({ T1: until });
    await t.app.inject({ method: "DELETE", url: "/api/leads/T1/snooze", cookies: rep });
    expect((await t.app.inject({ method: "GET", url: "/api/today/snoozes", cookies: rep })).json().snoozed).toEqual({});
  });
  it("is per user, and a rep cannot snooze someone else's lead", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    expect((await t.app.inject({ method: "POST", url: "/api/leads/T2/snooze", cookies: rep })).statusCode).toBe(403);
    await t.app.inject({ method: "POST", url: "/api/leads/T1/snooze", cookies: rep });
    const mgr = await t.login("mgr_1");
    expect((await t.app.inject({ method: "GET", url: "/api/today/snoozes", cookies: mgr })).json()).toEqual({ snoozed: {} });
  });
  it("never writes to Zoho", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    await t.app.inject({ method: "POST", url: "/api/leads/T1/snooze", cookies: rep });
    expect((await t.crm.getLead("T1"))?.status ?? null).toBe(null);
  });
});

import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";

function setup() {
  const t = setupEnrichment({});
  // Created 16 Nov 23:00 IST (= 17:30 UTC), 17 Nov 10:00 IST, 18 Nov 09:00 IST.
  t.crm.addLead({ id: "D1", lastName: "One", company: "A", ownerId: "rep_1", createdAt: "2026-11-16T17:30:00.000Z" } as never);
  t.crm.addLead({ id: "D2", lastName: "Two", company: "B", ownerId: "rep_2", createdAt: "2026-11-17T04:30:00.000Z" } as never);
  t.crm.addLead({ id: "D3", lastName: "Three", company: "C", ownerId: "rep_1", createdAt: "2026-11-18T03:30:00.000Z" } as never);
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login };
}
const ids = (r: { json(): { items: { id: string }[] } }) => r.json().items.map((i) => i.id).sort();

describe("leads list: Zoho created date, owner", () => {
  it("filters by created day in India time and shows the owner's name", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    const one = await t.app.inject({ method: "GET", url: "/api/leads?from=2026-11-17&to=2026-11-17", cookies: mgr });
    expect(ids(one)).toEqual(["D2"]);
    expect(ids(await t.app.inject({ method: "GET", url: "/api/leads?from=2026-11-16&to=2026-11-17", cookies: mgr }))).toEqual(["D1", "D2"]);
    expect(ids(await t.app.inject({ method: "GET", url: "/api/leads?from=2026-11-18", cookies: mgr }))).toEqual(["D3"]);
    expect(one.json().items[0].ownerName).toBe("Sam Rep");
  });
  it("managers filter by owner; salespeople always see only their own", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    expect(ids(await t.app.inject({ method: "GET", url: "/api/leads?owner=rep_2", cookies: mgr }))).toEqual(["D2"]);
    const rep = await t.login("rep_1");
    expect(ids(await t.app.inject({ method: "GET", url: "/api/leads?owner=rep_2", cookies: rep }))).toEqual(["D1", "D3"]);
    const owners = (await t.app.inject({ method: "GET", url: "/api/leads/owners", cookies: mgr })).json();
    expect(owners.map((o: { name: string }) => o.name)).toContain("Riya Rep");
  });
});

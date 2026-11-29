import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { REMOVED_USERS_KEY, removedUsers, setRemoved } from "../../src/http/auth.js";

function setup() {
  const t = setupEnrichment({ env: { ALLOWED_EMAIL_DOMAINS: "x.com" } });
  t.crm.addLead({ id: "D1", lastName: "One", company: "A", ownerId: "rep_1", createdAt: "2026-11-16T17:30:00.000Z" } as never);
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login };
}

describe("dead letters: pending vs replayed", () => {
  it("store counts and lists pending only on request", async () => {
    const t = setup();
    const dl = t.deps.stores.deadLetters;
    const ev = (n: number) => ({ event_id: `e${n}` }) as never;
    const a = await dl.add(ev(1), "r"); await dl.add(ev(2), "r");
    await dl.markReplayed(a.id);
    expect(await dl.count()).toBe(2);
    expect(await dl.count({ pending: true })).toBe(1);
    expect((await dl.list(10, { pending: true })).map((d) => d.eventId)).toEqual(["e2"]);
    expect((await dl.list(10, { pending: false })).map((d) => d.eventId)).toEqual(["e1"]);
    expect(await dl.list(10)).toHaveLength(2);
  });
});

describe("admin users: domain check", () => {
  it("rejects an email outside ALLOWED_EMAIL_DOMAINS and accepts an allowed one", async () => {
    const t = setup();
    const ops = await t.login("ops_1");
    const bad = await t.app.inject({ method: "PUT", url: "/api/admin/users/bob%40gmail.com", cookies: ops, payload: { role: "manager" } });
    expect(bad.statusCode).toBe(400);
    const ok = await t.app.inject({ method: "PUT", url: "/api/admin/users/bob%40x.com", cookies: ops, payload: { role: "manager" } });
    expect(ok.statusCode).toBe(200);
  });
});

describe("removed-users list fails closed", () => {
  it("missing value is empty; a read error or corrupt value throws and setRemoved does not truncate", async () => {
    const t = setup();
    const kv = t.deps.stores.kv;
    expect((await removedUsers(t.deps)).size).toBe(0);
    await setRemoved(t.deps, "a@x.com", true);
    await setRemoved(t.deps, "b@x.com", true);
    await kv.set(REMOVED_USERS_KEY, "{not json");
    await expect(removedUsers(t.deps)).rejects.toThrow();
    await expect(setRemoved(t.deps, "c@x.com", true)).rejects.toThrow();
    expect(await kv.get(REMOVED_USERS_KEY)).toBe("{not json"); // not overwritten
  });
});

describe("leads: bad dates and Zoho users failure", () => {
  it("an impossible date is ignored, not a 500", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    for (const qs of ["from=2026-13-01", "to=2026-01-32", "from=2026-00-10&to=2026-11-30"]) {
      expect((await t.app.inject({ method: "GET", url: `/api/leads?${qs}`, cookies: mgr })).statusCode).toBe(200);
    }
  });
  it("a failed Zoho users read is not cached", async () => {
    const t = setup();
    t.crm.addUser({ id: "bd_1", name: "Bina Sales", email: "b@x.com", role: "salesperson" });
    await t.deps.stores.roles!.setRole("b@x.com", "salesperson", "test");
    const mgr = await t.login("mgr_1");
    const crm = t.deps.crm as unknown as { listUsers: () => Promise<unknown> };
    const real = crm.listUsers.bind(crm);
    let fail = true;
    crm.listUsers = async () => { if (fail) throw new Error("zoho down"); return real(); };
    const owners = async () => (await t.app.inject({ method: "GET", url: "/api/leads/owners", cookies: mgr })).json();
    expect(await owners()).toEqual([]);
    fail = false;
    expect((await owners()).map((o: { name: string }) => o.name)).toContain("Bina Sales");
  });
});

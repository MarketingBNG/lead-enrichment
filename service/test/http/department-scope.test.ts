/**
 * Lasting check (departments, step 2): a manager placed in a department must not reach another department's leads through any route,
 * while managers in no department, admins and salespeople keep exactly what they had.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { loadConfig, saveConfig } from "../../src/services/allocation.js";
import { resetScopeCache } from "../../src/services/dept-scope.js";

beforeEach(() => resetScopeCache());

async function setup(opts: { placeManager?: boolean } = { placeManager: true }) {
  const t = setupEnrichment({ env: { ALLOWED_EMAIL_DOMAINS: "example.com" } });
  t.crm.addLead({ id: "IN1", firstName: "In", lastName: "Dept", company: "Alpha", ownerId: "rep_1", phone: "+919811111111" } as never);
  t.crm.addLead({ id: "OUT1", firstName: "Out", lastName: "Side", company: "Beta", ownerId: "rep_2", phone: "+919822222222" } as never);
  t.crm.addLead({ id: "ALLOC1", firstName: "Given", lastName: "ToDept", company: "Gamma", ownerId: "rep_2", phone: "+919833333333" } as never);
  // Sales OS allocated ALLOC1 to a rep in the department (rep1@example.com) while Zoho still names rep_2.
  const cfg = await loadConfig(t.deps);
  cfg.reps.push({ key: "r1", name: "Rep One", email: "rep1@example.com", status: "active", limits: { A: 0, B: 0, C: 0 } } as never);
  cfg.reps.push({ key: "r2", name: "Rep Two", email: "rep2@example.com", status: "active", limits: { A: 0, B: 0, C: 0 } } as never);
  await saveConfig(t.deps, cfg);
  await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({
    ALLOC1: { leadId: "ALLOC1", tier: "B", leadType: "meta", rowId: "b_meta", rep: "r1", assignedAt: "2026-12-01T00:00:00.000Z", slaDueAt: "2026-12-02T00:00:00.000Z", reassignAt: "2026-12-02T00:00:00.000Z", missedBy: [], warned: {}, overrides: 0, calls: [], log: [] },
  }));
  const r1 = await t.deps.stores.reviews.create({ kind: "lead_quality", record: { type: "lead", id: "IN1" }, assigneeId: "rep_1", title: "in", payload: {}, idempotencyKey: "rv-in" } as never);
  const r2 = await t.deps.stores.reviews.create({ kind: "lead_quality", record: { type: "lead", id: "OUT1" }, assigneeId: "rep_2", title: "out", payload: {}, idempotencyKey: "rv-out" } as never);
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  const ops = await login("ops_1");
  const add = await app.inject({ method: "POST", url: "/api/admin/departments", cookies: ops, payload: { name: "CFO 3" } });
  const dept = add.json().departments[0].id as string;
  const place = (email: string, as: string) => app.inject({ method: "POST", url: "/api/admin/departments/place", cookies: ops, payload: { email, departmentId: dept, as } });
  if (opts.placeManager) await place("mgr1@example.com", "head");
  await place("rep1@example.com", "member");
  return { ...t, app, login, ops, r1, r2 };
}
const ids = (r: { json: () => { items: Array<{ id: string }> } }) => r.json().items.map((l) => l.id).sort();

describe("department manager: only their department", () => {
  it("lead list, owner filter and counts show only the department's leads (owned or allocated to it)", async () => {
    const t = await setup();
    const mgr = await t.login("mgr_1");
    const all = await t.app.inject({ method: "GET", url: "/api/leads?gate=all&range=all", cookies: mgr });
    expect(all.statusCode).toBe(200);
    const got = ids(all);
    expect(got).toContain("IN1");
    expect(got).toContain("ALLOC1");
    expect(got).not.toContain("OUT1");
    // an owner outside the department matches nothing (no way around the scope)
    expect(ids(await t.app.inject({ method: "GET", url: "/api/leads?owner=rep_2", cookies: mgr }))).toEqual([]);
    const owners = (await t.app.inject({ method: "GET", url: "/api/leads/owners", cookies: mgr })).json() as Array<{ id: string }>;
    expect(owners.map((o) => o.id)).not.toContain("rep_2");
  });
  it("one lead or record by id: out of department is 403 on every route shape; in department works", async () => {
    const t = await setup();
    const mgr = await t.login("mgr_1");
    for (const url of ["/api/leads/OUT1", "/api/leads/OUT1/status-history", "/api/leads/OUT1/calls", "/api/records/lead/OUT1", "/api/allocation/lead/OUT1", "/api/leads/OUT1/activity", "/api/briefs/lead/OUT1"]) {
      expect((await t.app.inject({ method: "GET", url, cookies: mgr })).statusCode, url).toBe(403);
    }
    for (const [method, url] of [["POST", "/api/leads/OUT1/status"], ["POST", "/api/leads/OUT1/snooze"], ["POST", "/api/leads/OUT1/research"]] as const) {
      expect((await t.app.inject({ method, url, cookies: mgr, payload: {} })).statusCode, url).toBe(403);
    }
    expect((await t.app.inject({ method: "GET", url: "/api/leads/IN1", cookies: mgr })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/api/leads/ALLOC1", cookies: mgr })).statusCode).toBe(200);
    const bulk = await t.app.inject({ method: "POST", url: "/api/leads/bulk", cookies: mgr, payload: { ids: ["IN1", "OUT1"], action: "research" } });
    expect(bulk.statusCode).toBe(403);
  });
  it("reviews: list, counts and items only for the department", async () => {
    const t = await setup();
    const mgr = await t.login("mgr_1");
    const list = (await t.app.inject({ method: "GET", url: "/api/reviews", cookies: mgr })).json() as Array<{ id: string }>;
    expect(list.map((i) => i.id)).toEqual([t.r1.id]);
    expect((await t.app.inject({ method: "GET", url: "/api/reviews/count", cookies: mgr })).json().count).toBe(1);
    expect((await t.app.inject({ method: "GET", url: `/api/reviews/${t.r2.id}`, cookies: mgr })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: `/api/reviews/${t.r1.id}`, cookies: mgr })).statusCode).toBe(200);
  });
  it("allocation: only people in the department; every-department actions are refused", async () => {
    const t = await setup();
    const mgr = await t.login("mgr_1");
    const toOut = await t.app.inject({ method: "POST", url: "/api/allocation/lead/ALLOC1/assign", cookies: mgr, payload: { rep: "r2", reason: "test move" } });
    expect(toOut.statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/api/allocation/reps/r2/status", cookies: mgr, payload: { status: "leave" } })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/api/allocation/reps/r1/status", cookies: mgr, payload: { status: "meeting" } })).statusCode).toBe(200);
    for (const [method, url] of [["POST", "/api/allocation/timers"], ["GET", "/api/allocation/queue/hand-out"], ["POST", "/api/allocation/queue/hand-out"], ["GET", "/api/allocation/queue/to-crm-owners"], ["PUT", "/api/allocation/config"]] as const) {
      expect((await t.app.inject({ method, url, cookies: mgr, payload: { paused: true } })).statusCode, url).toBe(403);
    }
  });
});

describe("department manager: routes outside the per-lead hook (review findings)", () => {
  it("company-wide routes are refused: research import/pause/recheck/rerun/batch, feedback list, enrich-ready, dismiss-unlinked, ad spend, activity log", async () => {
    const t = await setup();
    const mgr = await t.login("mgr_1");
    const calls = [
      ["POST", "/api/research/import", { kind: "prompts", ids: ["OUT1"] }],
      ["GET", "/api/research/feedback/wrong", undefined],
      ["POST", "/api/research/pause", { paused: true }],
      ["POST", "/api/research/recheck", { ids: ["OUT1"], noEnrich: true }],
      ["POST", "/api/research/rerun", { ids: ["OUT1"], dryRun: true }],
      ["POST", "/api/research/batch", {}],
      ["GET", "/api/research/gate-preview", undefined],
      ["POST", "/api/enrichment/enrich-ready", {}],
      ["POST", "/api/reviews/dismiss-unlinked", {}],
      ["PUT", "/api/ad-spend", { month: "2026-12", kind: "source", key: "Meta", amount: 1 }],
      ["GET", "/api/activity?lead=OUT1", undefined],
      ["GET", "/api/activity/people", undefined],
    ] as const;
    for (const [method, url, payload] of calls) {
      expect((await t.app.inject({ method, url, cookies: mgr, ...(payload ? { payload } : {}) })).statusCode, `${method} ${url}`).toBe(403);
    }
    // the starting form of the gate preview, and HEAD copies of GET routes, are refused too
    expect((await t.app.inject({ method: "POST", url: "/api/research/gate-preview", cookies: mgr, payload: {} })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "HEAD", url: "/api/activity", cookies: mgr })).statusCode).toBe(403);
    // an admin still can
    expect((await t.app.inject({ method: "GET", url: "/api/activity/people", cookies: t.ops })).statusCode).not.toBe(403);
  });
  it("the fact-check audit's wrong list (lead names and claims) is hidden from a department manager", async () => {
    const t = await setup();
    await t.deps.stores.kv.set("research:audit:latest", JSON.stringify({ at: "2026-12-20T00:00:00.000Z", sampled: 1, claims: 1, confirmed: 0, contradicted: 1, unverified: 0, pct: 0, byKind: {}, wrong: [{ zohoLeadId: "OUT1", claim: "Beta has 900 staff", note: "site says 90" }], errors: 0 }));
    const mgr = await t.login("mgr_1");
    const u = (await t.app.inject({ method: "GET", url: "/api/enrichment/usage", cookies: mgr })).json();
    expect(JSON.stringify(u)).not.toContain("Beta has 900 staff");
    const admin = (await t.app.inject({ method: "GET", url: "/api/enrichment/usage", cookies: t.ops })).json();
    expect(JSON.stringify(admin)).toContain("Beta has 900 staff");
  });
  it("marking another department's outreach draft sent is refused", async () => {
    const t = await setup();
    const mgr = await t.login("mgr_1");
    const d = await t.deps.stores.reviews.create({ kind: "outreach_draft", record: { type: "lead", id: "OUT1" }, assigneeId: "rep_2", title: "draft", payload: {}, idempotencyKey: "od-out" } as never);
    expect((await t.app.inject({ method: "POST", url: `/api/outreach/${d.id}/mark-sent`, cookies: mgr, payload: { channel: "email" } })).statusCode).toBe(403);
  });
  it("the owner filter list stays in the department even on the fallback path (no lead copy)", async () => {
    const t = await setup();
    await t.login("rep_2"); // rep_2 now appears in the signed-in list the fallback reads
    const mgr = await t.login("mgr_1");
    const owners = (await t.app.inject({ method: "GET", url: "/api/leads/owners", cookies: mgr })).json() as Array<{ id: string }>;
    expect(owners.map((o) => o.id)).not.toContain("rep_2");
  });
  it("an unreadable departments board fails closed for managers (never opens every department)", async () => {
    const t = await setup();
    const mgr = await t.login("mgr_1");
    await t.deps.stores.kv.set("org:departments", "{not json");
    expect((await t.app.inject({ method: "GET", url: "/api/leads/OUT1", cookies: mgr })).statusCode).toBe(503);
    // admins are not affected, and saving the board again repairs it
    expect((await t.app.inject({ method: "GET", url: "/api/leads/OUT1", cookies: t.ops })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "POST", url: "/api/admin/departments", cookies: t.ops, payload: { name: "Fresh" } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/api/leads/OUT1", cookies: mgr })).statusCode).toBe(200);
  });
  it("an API key acting for a department manager gets that manager's scope", async () => {
    const t = await setup();
    const made = await t.app.inject({ method: "POST", url: "/api/admin/api-keys", cookies: t.ops, payload: { name: "Dialer", role: "manager", actsForAny: true } });
    expect(made.statusCode).toBe(201);
    const key = made.json().key as string;
    const as = (email: string) => ({ "x-api-key": key, "x-act-as": email });
    // mgr1@example.com is a manager
    expect((await t.app.inject({ method: "PUT", url: "/api/admin/users/mgr1@example.com", cookies: t.ops, payload: { role: "manager" } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/api/leads/OUT1", headers: as("mgr1@example.com") })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: "/api/leads/IN1", headers: as("mgr1@example.com") })).statusCode).toBe(200);
    // the key acting for nobody (the app itself) is not narrowed
    expect((await t.app.inject({ method: "GET", url: "/api/leads/OUT1", headers: { "x-api-key": key } })).statusCode).toBe(200);
    // timers resumed for new leads only: the dialer gets no deadlines for a lead held from before (no countdown, no "late")
    const cfg = await loadConfig(t.deps);
    await saveConfig(t.deps, { ...cfg, timersFrom: "2026-12-10T00:00:00.000Z" });
    const mine = (await t.app.inject({ method: "GET", url: "/api/allocation/mine", headers: as("rep1@example.com") })).json();
    const held = (mine.open as Array<{ leadId: string; noTimer?: boolean; slaDueAt: string | null; reassignAt: string | null }>).find((a) => a.leadId === "ALLOC1")!;
    expect(held).toMatchObject({ noTimer: true, slaDueAt: null, reassignAt: null });
  });
});

describe("departments board: several at once, several departments", () => {
  it("moves many people in one call; 'add' keeps a person in two departments and their scope covers both; 'remove' takes them out of one", async () => {
    const t = await setup();
    const other = (await t.app.inject({ method: "POST", url: "/api/admin/departments", cookies: t.ops, payload: { name: "Other" } })).json().departments.find((d: { name: string }) => d.name === "Other").id as string;
    // rep2 (owner of OUT1) goes to Other; then mgr1 is ALSO added to Other as manager
    const bulk = await t.app.inject({ method: "POST", url: "/api/admin/departments/place", cookies: t.ops, payload: { emails: ["rep2@example.com", "x@example.com"], departmentId: other, as: "member" } });
    expect(bulk.statusCode).toBe(200);
    expect(bulk.json().departments.find((d: { id: string }) => d.id === other).members).toEqual(["rep2@example.com", "x@example.com"]);
    const add = await t.app.inject({ method: "POST", url: "/api/admin/departments/place", cookies: t.ops, payload: { email: "mgr1@example.com", departmentId: other, as: "manager", mode: "add" } });
    const ds = add.json().departments as Array<{ id: string; head: string | null; managers: string[] }>;
    expect(ds.find((d) => d.id !== other)!.head).toBe("mgr1@example.com"); // still head of CFO 3
    expect(ds.find((d) => d.id === other)!.managers).toEqual(["mgr1@example.com"]);
    const mgr = await t.login("mgr_1");
    expect((await t.app.inject({ method: "GET", url: "/api/leads/OUT1", cookies: mgr })).statusCode).toBe(200); // Other's lead, now in scope
    expect((await t.app.inject({ method: "GET", url: "/api/departments", cookies: mgr })).json().mineAll).toHaveLength(2);
    // out of Other only: back to CFO 3 alone
    await t.app.inject({ method: "POST", url: "/api/admin/departments/place", cookies: t.ops, payload: { email: "mgr1@example.com", departmentId: other, mode: "remove" } });
    resetScopeCache();
    const mgr2 = await t.login("mgr_1");
    expect((await t.app.inject({ method: "GET", url: "/api/leads/OUT1", cookies: mgr2 })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: "/api/leads/IN1", cookies: mgr2 })).statusCode).toBe(200);
  });
  it("lists only people who have signed in", async () => {
    const t = await setup();
    const people = (await t.app.inject({ method: "GET", url: "/api/admin/departments", cookies: t.ops })).json().people as Array<{ email: string }>;
    // rep2@example.com is an allocation rep who never signed in and is on no department
    expect(people.map((p) => p.email)).not.toContain("rep2@example.com");
  });
});

describe("department call timers", () => {
  it("a department manager switches only their own department, only while company-wide timers are paused; the board shows it", async () => {
    const t = await setup();
    const mgr = await t.login("mgr_1");
    const other = (await t.app.inject({ method: "POST", url: "/api/admin/departments", cookies: t.ops, payload: { name: "Other" } })).json().departments.find((d: { name: string }) => d.name === "Other").id as string;
    const mine = (await t.app.inject({ method: "GET", url: "/api/departments", cookies: mgr })).json().mine.id as string;
    const flip = (cookies: Record<string, string>, departmentId: string, on: boolean) => t.app.inject({ method: "POST", url: "/api/allocation/timers/department", cookies, payload: { departmentId, on } });
    expect((await flip(t.ops, mine, true)).statusCode).toBe(409); // timers run company-wide: nothing to switch
    expect((await t.app.inject({ method: "POST", url: "/api/allocation/timers", cookies: t.ops, payload: { paused: true } })).statusCode).toBe(200);
    expect((await flip(mgr, other, true)).statusCode).toBe(403);
    expect((await flip(mgr, mine, true)).statusCode).toBe(200);
    expect((await flip(t.ops, other, true)).statusCode).toBe(200);
    const board = (await t.app.inject({ method: "GET", url: "/api/allocation/board", cookies: t.ops })).json();
    expect(Object.keys(board.deptTimers).sort()).toEqual([mine, other].sort());
    expect(board.timersPaused).toBeTruthy(); // the company-wide switch stays paused
    expect((await flip(mgr, "nope", true)).statusCode).toBe(404);
  });
});

describe("reports by department (step 3)", () => {
  it("a department manager's board and reports show only the department, whatever ?department= says", async () => {
    const t = await setup();
    const mgr = await t.login("mgr_1");
    const board = (await t.app.inject({ method: "GET", url: "/api/allocation/board?department=nope", cookies: mgr })).json();
    expect(board.department.name).toBe("CFO 3");
    expect(board.reps.map((r: { key: string }) => r.key)).toEqual(["r1"]);
    expect(board.open.map((a: { leadId: string }) => a.leadId)).toEqual(["ALLOC1"]);
    const sales = await t.app.inject({ method: "GET", url: "/api/sales-report", cookies: mgr });
    expect(sales.statusCode).toBe(200);
    for (const r of sales.json().reps as Array<{ rep: string }>) expect(["r1", "rep_1", "mgr_1"]).toContain(r.rep);
    for (const url of ["/api/allocation/report", "/api/owner-workload", "/api/status-changes", "/api/manager/overview"]) {
      const r = await t.app.inject({ method: "GET", url, cookies: mgr });
      expect(r.statusCode, url).toBe(200);
    }
    const ov = (await t.app.inject({ method: "GET", url: "/api/manager/overview", cookies: mgr })).json();
    for (const s of [...ov.stale, ...ov.overdue] as Array<{ ownerId?: string }>) expect(["rep_1", "mgr_1"]).toContain(s.ownerId);
    expect((await t.app.inject({ method: "GET", url: "/api/departments", cookies: mgr })).json().mine.name).toBe("CFO 3");
  });
  it("an admin sees everything, or picks one department", async () => {
    const t = await setup();
    const all = (await t.app.inject({ method: "GET", url: "/api/allocation/board", cookies: t.ops })).json();
    expect(all.reps.map((r: { key: string }) => r.key)).toEqual(expect.arrayContaining(["r1", "r2"]));
    const list = (await t.app.inject({ method: "GET", url: "/api/departments", cookies: t.ops })).json();
    expect(list.mine).toBeNull();
    const id = list.departments[0].id;
    const one = (await t.app.inject({ method: "GET", url: `/api/allocation/board?department=${id}`, cookies: t.ops })).json();
    expect(one.reps.map((r: { key: string }) => r.key)).toEqual(["r1"]);
    expect((await t.app.inject({ method: "GET", url: "/api/allocation/board?department=nope", cookies: t.ops })).statusCode).toBe(404);
  });
});

describe("unchanged for everyone else", () => {
  it("a manager in no department, an admin and a salesperson keep what they had", async () => {
    const t = await setup({ placeManager: false });
    for (const who of ["mgr_1", "ops_1"]) {
      const c = await t.login(who);
      const got = ids(await t.app.inject({ method: "GET", url: "/api/leads?gate=all&range=all", cookies: c }));
      expect(got, who).toEqual(expect.arrayContaining(["IN1", "OUT1", "ALLOC1"]));
      expect((await t.app.inject({ method: "GET", url: "/api/leads/OUT1", cookies: c })).statusCode, who).toBe(200);
    }
    const rep = await t.login("rep_1");
    const repGot = ids(await t.app.inject({ method: "GET", url: "/api/leads?gate=all&range=all", cookies: rep }));
    expect(repGot).toContain("IN1");
    expect(repGot).not.toContain("OUT1");
  });
  it("a department manager is refused, not shown everything, when the CRM users list cannot be read", async () => {
    const t = await setup();
    const mgr = await t.login("mgr_1");
    t.crm.listUsers = async () => { throw new Error("zoho down"); };
    resetScopeCache();
    expect((await t.app.inject({ method: "GET", url: "/api/leads", cookies: mgr })).statusCode).toBe(503);
  });
});

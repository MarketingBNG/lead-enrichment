import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { loadConfig, saveConfig } from "../../src/services/allocation.js";
import { CALL_SUMMARY_VERSION, MIRROR_STATE_KEY } from "../../src/services/lead-mirror.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";

const NOW = "2026-11-24T05:00:00.000Z";
const asg = (id: string, extra: Record<string, unknown> = {}) => ({
  leadId: id, leadName: `Lead ${id}`, tier: "A", leadType: "direct", rowId: "a_direct", rep: null, createdAt: "2026-11-24T04:00:00.000Z", assignedAt: "2026-11-24T04:30:00.000Z",
  slaDueAt: "2026-11-24T04:35:00.000Z", reassignAt: "2026-11-24T05:00:00.000Z", missedBy: [], warned: {}, overrides: 0, calls: [], log: [{ at: "2026-11-24T04:30:00.000Z", kind: "manager_queue" }], ...extra,
});

async function setup() {
  const t = setupEnrichment({ env: { ALLOWED_EMAIL_DOMAINS: "example.com" } });
  const cfg = { ...previousAllocConfig(), enabled: true };
  cfg.reps = cfg.reps.map((r) => (r.key === "sadhana" ? { ...r, email: "rep1@example.com" } : r));
  await saveConfig(t.deps, cfg);
  await t.deps.stores.kv.set(MIRROR_STATE_KEY, JSON.stringify({ fullLoadCompletedAt: NOW, lastSyncAt: NOW, callSummaryVersion: CALL_SUMMARY_VERSION }));
  await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({
    Q1: asg("Q1"), Q2: asg("Q2", { tier: "B", rowId: "b_website", leadType: "website" }),
    CALLED: asg("CALLED", { firstCallAt: "2026-11-24T04:40:00.000Z", calls: [{ id: "zoho:x", at: "2026-11-24T04:40:00.000Z", source: "zoho" }] }),
  }));
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login };
}

describe("manager queue: board and hand-out routes", () => {
  it("the board's queue leaves out a lead that was already called", async () => {
    const t = await setup();
    const r = await t.app.inject({ method: "GET", url: "/api/allocation/board", cookies: await t.login("mgr_1") });
    expect(r.statusCode).toBe(200);
    expect(r.json().managerQueue.map((a: { leadId: string }) => a.leadId).sort()).toEqual(["Q1", "Q2"]);
  });
  it("a salesperson gets 403 on the preview and on the hand-out, and nothing changes", async () => {
    const t = await setup();
    const rep = await t.login("rep_1");
    const before = await t.deps.stores.kv.get("alloc:assignments");
    expect((await t.app.inject({ method: "GET", url: "/api/allocation/queue/hand-out", cookies: rep })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/api/allocation/queue/hand-out", cookies: rep })).statusCode).toBe(403);
    expect(await t.deps.stores.kv.get("alloc:assignments")).toBe(before);
  });
  it("a manager sees the preview (no lead list, nothing changed), then hands out and the lead leaves the queue", async () => {
    const t = await setup();
    const mgr = await t.login("mgr_1");
    const before = await t.deps.stores.kv.get("alloc:assignments");
    const p = await t.app.inject({ method: "GET", url: "/api/allocation/queue/hand-out", cookies: mgr });
    expect(p.statusCode).toBe(200);
    expect(p.json()).toMatchObject({ applied: false, callsChecked: true, waiting: 2, handedOut: 2, stillWaiting: 0, max: 300 });
    expect(p.json()).not.toHaveProperty("leads");
    expect(await t.deps.stores.kv.get("alloc:assignments")).toBe(before);
    const d = await t.app.inject({ method: "POST", url: "/api/allocation/queue/hand-out", cookies: mgr });
    expect(d.statusCode).toBe(200);
    expect(d.json()).toMatchObject({ applied: true, handedOut: 2, stillWaiting: 0 });
    expect(d.json()).not.toHaveProperty("leads");
    const all = JSON.parse((await t.deps.stores.kv.get("alloc:assignments"))!);
    expect(all.Q1.rep).toBeTruthy(); expect(all.Q2.rep).toBeTruthy(); expect(all.CALLED.rep).toBeNull();
    const board = await t.app.inject({ method: "GET", url: "/api/allocation/board", cookies: mgr });
    expect(board.json().managerQueue).toEqual([]);
  });
  it("with allocation off the hand-out is refused with words, not a code", async () => {
    const t = await setup();
    const c = await loadConfig(t.deps); c.enabled = false; await saveConfig(t.deps, c);
    const r = await t.app.inject({ method: "POST", url: "/api/allocation/queue/hand-out", cookies: await t.login("mgr_1") });
    expect(r.statusCode).toBe(409);
    expect(r.json().message).toMatch(/Allocation is off/);
  });
  it("without the copy of Zoho the hand-out is refused (409) and says why; the preview says calls were not checked", async () => {
    const t = await setup();
    await t.deps.stores.kv.set(MIRROR_STATE_KEY, JSON.stringify({}));
    const mgr = await t.login("mgr_1");
    const before = await t.deps.stores.kv.get("alloc:assignments");
    const p = await t.app.inject({ method: "GET", url: "/api/allocation/queue/hand-out", cookies: mgr });
    expect(p.json()).toMatchObject({ callsChecked: false, handedOut: 0, waiting: 2 });
    const d = await t.app.inject({ method: "POST", url: "/api/allocation/queue/hand-out", cookies: mgr });
    expect(d.statusCode).toBe(409);
    expect(d.json().message).toMatch(/could not be read/);
    expect(await t.deps.stores.kv.get("alloc:assignments")).toBe(before);
  });
});

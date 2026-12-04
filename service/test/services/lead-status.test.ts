import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { OverlayCrm } from "../../src/adapters/overlay/overlay-crm.js";
import { buildServer } from "../../src/http/server.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import type { HttpServices } from "../../src/http/types.js";
import { leadMirrorSync } from "../../src/services/lead-mirror.js";
import { applyLocalStatuses, LeadStatusError, pendingLocalStatuses, setLeadStatus, syncLocalStatuses } from "../../src/services/lead-status.js";
import { leadCountRows } from "../../src/http/routes/manager.js";

const STATUSES = ["Untouched Lead", "Not Reachable", "Follow-up", "Semi-Qualified Lead", "Dead Lead"];
const actor = { id: "rep_1", name: "Riya Rep", source: "console" };

/** Zoho read-only (as live): the fake Zoho wrapped in the local overlay. `zoho` is the fake Zoho itself. */
function setup(readOnly = true) {
  const t = setupEnrichment({});
  const zoho = t.crm;
  (zoho as unknown as Record<string, unknown>).leadPicklists = async () => ({ statuses: STATUSES, sources: [] });
  const writable = t.deps.crm;
  const overlay = new OverlayCrm({ inner: zoho, store: t.deps.stores.overlay!, clock: t.clock, ids: t.deps.ids, policy: t.config.policy });
  t.deps.crm = readOnly ? overlay : writable;
  let n = 0;
  /** Adds or changes a lead in Zoho (a later modifiedAt each time, so the next sync reads it). */
  const lead = (id: string, over: Record<string, unknown>) => {
    t.clock.advance(60_000);
    const at = t.clock.now().toISOString();
    return zoho.addLead({ id, lastName: `L ${id}`, company: `Co ${id}`, ownerId: "rep_1", createdAt: `2026-02-0${1 + (n++ % 8)}T05:00:00.000Z`, modifiedAt: at, ...over } as never);
  };
  const sync = async () => { t.clock.advance(60_000); await leadMirrorSync(t.deps); };
  const copyStatus = async (id: string) => (await t.deps.stores.leadMirror!.query({ ids: [id], limit: 1 })).items[0]?.rawStatus ?? null;
  const zohoWrites = () => zoho.calls.filter((c) => c.method === "setLeadRawStatus" || c.method === "updateLead");
  const goWritable = () => { t.deps.crm = writable; };
  return { ...t, zoho, lead, sync, copyStatus, zohoWrites, goWritable };
}

describe("lead status picked in Sales OS", () => {
  it("Zoho read-only: saved here, shown everywhere, never written to Zoho, and it survives the next syncs", async () => {
    const t = setup();
    t.lead("L1", { rawStatus: "Untouched Lead" });
    t.lead("L2", { rawStatus: "Untouched Lead" });
    await t.sync();
    const r = await setLeadStatus(t.deps, "L1", "Follow-up", actor);
    expect(r).toEqual({ from: "Untouched Lead", to: "Follow-up", changed: true, waitingForZoho: true });
    expect(t.zohoWrites()).toEqual([]);
    expect(await t.copyStatus("L1")).toBe("Follow-up");
    expect((await t.deps.crm.getLead("L1"))?.legacyStatus).toBe("Follow-up");
    // filters read the copy: the lead is under its new status only
    const by = async (status: string) => (await t.deps.stores.leadMirror!.query({ status, limit: 50 })).items.map((l) => l.id);
    expect(await by("Follow-up")).toEqual(["L1"]);
    expect(await by("Untouched Lead")).toEqual(["L2"]);
    // Zoho still says Untouched and the lead changes there for another reason (a note, a call): the pick stays
    t.lead("L1", { rawStatus: "Untouched Lead", title: "Owner" });
    await t.sync();
    expect(await t.copyStatus("L1")).toBe("Follow-up");
    expect((await pendingLocalStatuses(t.deps)).get("L1")).toMatchObject({ to: "Follow-up", baseline: "Untouched Lead", by: "rep_1" });
    const log = await t.deps.stores.statusLog!.forLead("L1");
    expect(log.map((c) => `${c.from}>${c.to}`)).toEqual(["Untouched Lead>Follow-up"]);
    expect((await t.deps.stores.audit.forRecord({ type: "lead", id: "L1" })).filter((a) => a.action === "lead.status")).toHaveLength(1);
    // the same status again changes nothing
    expect(await setLeadStatus(t.deps, "L1", "Follow-up", actor)).toMatchObject({ changed: false, waitingForZoho: true });
    expect(await syncLocalStatuses(t.deps)).toMatchObject({ waiting: 1, sent: 0 });
    expect(t.zohoWrites()).toEqual([]);
  });

  it("Zoho wins: a status changed in Zoho afterwards replaces the one picked here", async () => {
    const t = setup();
    t.lead("L1", { rawStatus: "Untouched Lead" });
    await t.sync();
    await setLeadStatus(t.deps, "L1", "Follow-up", actor);
    t.lead("L1", { rawStatus: "Dead Lead" });
    await t.sync();
    expect(await t.copyStatus("L1")).toBe("Dead Lead");
    expect((await pendingLocalStatuses(t.deps)).size).toBe(0);
    expect((await t.deps.crm.getLead("L1"))?.legacyStatus).not.toBe("Follow-up");
    expect((await t.deps.stores.audit.forRecord({ type: "lead", id: "L1" })).some((a) => a.action === "lead.status_sync")).toBe(true);
    expect(t.zohoWrites()).toEqual([]);
  });

  it("Zoho gets the same status itself: nothing is left waiting, and a later Zoho change shows", async () => {
    const t = setup();
    t.lead("L1", { rawStatus: "Untouched Lead" });
    await t.sync();
    await setLeadStatus(t.deps, "L1", "Follow-up", actor);
    t.lead("L1", { rawStatus: "Follow-up" });
    await t.sync();
    expect((await pendingLocalStatuses(t.deps)).size).toBe(0);
    expect(await t.copyStatus("L1")).toBe("Follow-up");
    t.lead("L1", { rawStatus: "Untouched Lead" }); // set back in Zoho: Zoho's value, not the old pick
    await t.sync();
    expect(await t.copyStatus("L1")).toBe("Untouched Lead");
    expect(t.zohoWrites()).toEqual([]);
  });

  it("a pick is taken against what Zoho has right now, not a copy that is one sync behind", async () => {
    const t = setup();
    t.lead("L1", { rawStatus: "Untouched Lead" });
    await t.sync();
    t.lead("L1", { rawStatus: "Not Reachable" }); // changed in Zoho a moment ago; the copy still says Untouched
    await setLeadStatus(t.deps, "L1", "Follow-up", actor);
    expect((await pendingLocalStatuses(t.deps)).get("L1")).toMatchObject({ to: "Follow-up", baseline: "Not Reachable" });
    await t.sync();
    expect(await t.copyStatus("L1")).toBe("Follow-up"); // the pick was made after Zoho's change: it stays
  });

  it("the Manager counts stay one grouped query after a status pick (no read of every lead)", async () => {
    const t = setup();
    t.lead("L1", { rawStatus: "Untouched Lead" });
    t.lead("L2", { rawStatus: "Untouched Lead" });
    await t.sync();
    await setLeadStatus(t.deps, "L1", "Follow-up", actor);
    const mirror = t.deps.stores.leadMirror!;
    let scans = 0;
    const query = mirror.query.bind(mirror);
    mirror.query = async (o) => { scans++; return query(o); };
    const rows = await leadCountRows(t.deps);
    expect(scans).toBe(0);
    expect(Object.fromEntries(rows.map((r) => [r.status, r.n]))).toEqual({ "Follow-up": 1, "Untouched Lead": 1 });
  });

  it("picked twice, then back to Zoho's status: one waiting record, and none when it matches Zoho again", async () => {
    const t = setup();
    t.lead("L1", { rawStatus: "Untouched Lead" });
    await t.sync();
    await setLeadStatus(t.deps, "L1", "Not Reachable", actor);
    await setLeadStatus(t.deps, "L1", "Follow-up", actor);
    expect((await pendingLocalStatuses(t.deps)).get("L1")).toMatchObject({ to: "Follow-up", baseline: "Untouched Lead", was: ["Not Reachable"] });
    expect(await t.copyStatus("L1")).toBe("Follow-up");
    // a row read back from the copy before the second pick still carries the first pick: it is not taken for a Zoho change
    const stale = { ...(await t.deps.stores.leadMirror!.query({ ids: ["L1"], limit: 1 })).items[0]!, rawStatus: "Not Reachable" };
    expect((await applyLocalStatuses(t.deps, [stale], true))[0]!.rawStatus).toBe("Follow-up");
    expect((await pendingLocalStatuses(t.deps)).size).toBe(1);
    await t.deps.stores.leadMirror!.upsertMany([stale], t.clock.now().toISOString());
    expect(await syncLocalStatuses(t.deps, { force: true })).toMatchObject({ waiting: 1, repaired: 1 });
    // the safety net runs every 10 minutes, not on every 20-second sync
    await t.deps.stores.leadMirror!.upsertMany([{ ...(await t.deps.stores.leadMirror!.query({ ids: ["L1"], limit: 1 })).items[0]!, rawStatus: "Not Reachable" }], t.clock.now().toISOString());
    expect(await syncLocalStatuses(t.deps)).toMatchObject({ waiting: 1, repaired: 0 });
    expect(await syncLocalStatuses(t.deps, { force: true })).toMatchObject({ repaired: 1 });
    expect(await t.copyStatus("L1")).toBe("Follow-up");
    expect(await setLeadStatus(t.deps, "L1", "Untouched Lead", actor)).toMatchObject({ changed: true, waitingForZoho: false });
    expect((await pendingLocalStatuses(t.deps)).size).toBe(0);
    expect(await t.copyStatus("L1")).toBe("Untouched Lead");
  });

  it("when writing is switched on: waiting statuses are written to Zoho once, unless Zoho changed meanwhile", async () => {
    const t = setup();
    t.lead("L1", { rawStatus: "Untouched Lead" });
    t.lead("L2", { rawStatus: "Untouched Lead" });
    t.lead("L3", { rawStatus: "Untouched Lead" });
    await t.sync();
    await setLeadStatus(t.deps, "L1", "Follow-up", actor);
    await setLeadStatus(t.deps, "L2", "Dead Lead", actor);
    await setLeadStatus(t.deps, "L3", "Follow-up", actor);
    t.lead("L2", { rawStatus: "Semi-Qualified Lead" }); // changed in Zoho, not synced yet
    t.lead("L3", { rawStatus: "Follow-up" }); // someone set the same status in Zoho
    t.goWritable();
    expect(await syncLocalStatuses(t.deps)).toMatchObject({ waiting: 3, sent: 1, dropped: 2, failed: 0 });
    expect(t.zoho.calls.filter((c) => c.method === "setLeadRawStatus").map((c) => c.args)).toEqual([["L1", "Follow-up"]]);
    expect((await t.zoho.getLead("L1"))?.legacyStatus).toBe("Follow-up");
    expect(await t.copyStatus("L2")).toBe("Semi-Qualified Lead");
    expect((await pendingLocalStatuses(t.deps)).size).toBe(0);
    // nothing left: a second run writes nothing
    expect(await syncLocalStatuses(t.deps)).toMatchObject({ waiting: 0, sent: 0 });
    expect(t.zoho.calls.filter((c) => c.method === "setLeadRawStatus")).toHaveLength(1);
    // and the sync that follows keeps Zoho's statuses
    await t.sync();
    expect([await t.copyStatus("L1"), await t.copyStatus("L2"), await t.copyStatus("L3")]).toEqual(["Follow-up", "Semi-Qualified Lead", "Follow-up"]);
  });

  it("a failed Zoho write stays waiting and is tried again", async () => {
    const t = setup();
    t.lead("L1", { rawStatus: "Untouched Lead" });
    await t.sync();
    await setLeadStatus(t.deps, "L1", "Follow-up", actor);
    t.goWritable();
    t.zoho.failNext("setLeadRawStatus" as never, new Error("Zoho said no"));
    expect(await syncLocalStatuses(t.deps)).toMatchObject({ sent: 0, failed: 1 });
    expect((await pendingLocalStatuses(t.deps)).get("L1")).toMatchObject({ to: "Follow-up", tries: 1 });
    expect(await syncLocalStatuses(t.deps)).toMatchObject({ sent: 1, failed: 0 });
  });

  it("Zoho writable: written to Zoho at once; a wrong status or a converted lead is refused", async () => {
    const t = setup(false);
    t.lead("L1", { rawStatus: "Untouched Lead" });
    t.lead("LC", { rawStatus: "Untouched Lead", converted: true });
    await t.sync();
    expect(await setLeadStatus(t.deps, "L1", "Not Reachable", actor)).toEqual({ from: "Untouched Lead", to: "Not Reachable", changed: true, waitingForZoho: false });
    expect(t.zoho.calls.filter((c) => c.method === "setLeadRawStatus").map((c) => c.args)).toEqual([["L1", "Not Reachable"]]);
    expect(await t.copyStatus("L1")).toBe("Not Reachable");
    expect((await pendingLocalStatuses(t.deps)).size).toBe(0);
    await expect(setLeadStatus(t.deps, "L1", "Won the lottery", actor)).rejects.toBeInstanceOf(LeadStatusError);
    await expect(setLeadStatus(t.deps, "LC", "Follow-up", actor)).rejects.toMatchObject({ code: "converted" });
    await expect(setLeadStatus(t.deps, "nope", "Follow-up", actor)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("POST /leads/:id/status", () => {
  async function http() {
    const t = setup();
    t.lead("L1", { rawStatus: "Untouched Lead", ownerId: "rep_1" });
    t.lead("L9", { rawStatus: "Untouched Lead", ownerId: "rep_2" });
    await t.sync();
    const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
    const login = async (userId: string) => {
      const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
      return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    };
    return { ...t, app, login };
  }

  it("the owner or a manager sets it; the lead page shows it as waiting for Zoho, with who picked it in the history", async () => {
    const t = await http();
    const rep = await t.login("rep_1");
    const post = (id: string, status: string, cookies: Record<string, string>) => t.app.inject({ method: "POST", url: `/api/leads/${id}/status`, payload: { status }, cookies });
    expect((await post("L9", "Follow-up", rep)).statusCode).toBe(403);
    expect((await post("L1", "Nonsense", rep)).statusCode).toBe(400);
    const ok = await post("L1", "Follow-up", rep);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ from: "Untouched Lead", to: "Follow-up", changed: true, waitingForZoho: true });
    const d = (await t.app.inject({ method: "GET", url: "/api/leads/L1", cookies: rep })).json();
    expect(d.lead).toMatchObject({ rawStatus: "Follow-up", statusWaiting: { zohoStatus: "Untouched Lead", by: "rep_1" } });
    const list = (await t.app.inject({ method: "GET", url: "/api/leads?status=Follow-up", cookies: rep })).json();
    expect(list.items.map((i: { id: string }) => i.id)).toEqual(["L1"]);
    const h = (await t.app.inject({ method: "GET", url: "/api/leads/L1/status-history", cookies: rep })).json();
    expect(h.salesOs).toMatchObject([{ from: "Untouched Lead", to: "Follow-up", by: "rep_1", source: "sales_os" }]);
    expect((await post("L9", "Dead Lead", await t.login("mgr_1"))).statusCode).toBe(200);
    expect(t.zohoWrites()).toEqual([]);
  });
});

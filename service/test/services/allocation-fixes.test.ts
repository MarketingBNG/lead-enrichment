import { describe, expect, it } from "vitest";
import { allocateLead, allocationSweep, loadAll, loadConfig, recordDialerCall, saveConfig, setOutcome, setZohoOwnerSync, startCall, syncZohoOwner } from "../../src/services/allocation.js";
import { setRemoved } from "../../src/http/auth.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

const setup = async () => {
  const t = makeTestDeps({ now: "2026-11-24T05:00:00.000Z" });
  t.crm.addLead({ id: "L1", firstName: "Asha", lastName: "Rao", company: "Acme", leadSource: "Calendly", phone: "+919800000000", email: "a@acme.com" });
  const c = { ...previousAllocConfig(), enabled: true }; await saveConfig(t.deps, c);
  return t;
};
/** Make the sweep see these gates for the given leads (the research store is not what is under test). */
const gates = (t: Awaited<ReturnType<typeof setup>>, g: Record<string, { outcome: string; priority?: string } | undefined>, fresh: string[] = []) => {
  const r = t.deps.stores.research as unknown as { forLeads: unknown; leadIdsByGate: unknown };
  r.leadIdsByGate = async () => fresh;
  r.forLeads = async (ids: string[]) => Object.fromEntries(ids.filter((id) => g[id]).map((id) => [id, [{ status: "done", gate: { reasons: [], ...g[id] }, requestedAt: "2026-11-24T04:00:00.000Z", completedAt: "2026-11-24T04:30:00.000Z" }]]));
};

describe("dialer webhook and pending outcome (#1)", () => {
  it("merges the dialer's call id into the console call and an update never re-arms the outcome", async () => {
    const t = await setup();
    await allocateLead(t.deps, "L1", { priority: "P1" });
    await startCall(t.deps, "L1", "sadhana");
    await setOutcome(t.deps, "L1", "no_answer", "x");
    await recordDialerCall(t.deps, { leadId: "L1", callId: "CA123", durationSec: 5 });
    let a = (await loadAll(t.deps)).L1!;
    expect(a.calls).toHaveLength(1);
    expect(a.outcomePending).toBe(false);
    await recordDialerCall(t.deps, { leadId: "L1", callId: "CA123", recordingUrl: "http://r" });
    a = (await loadAll(t.deps)).L1!;
    expect(a.calls).toHaveLength(1); expect(a.calls[0]!.recordingUrl).toBe("http://r"); expect(a.outcomePending).toBe(false);
  });
  it("a closed lead never blocks the rep's next call", async () => {
    const t = await setup();
    t.crm.addLead({ id: "L2", firstName: "B", lastName: "C", company: "Beta", leadSource: "Calendly", phone: "+919800000001" });
    await allocateLead(t.deps, "L1", { priority: "P1" }); await allocateLead(t.deps, "L2", { priority: "P1" });
    await startCall(t.deps, "L1", "sadhana");
    await setOutcome(t.deps, "L1", "wrong_number", "x");
    const all = await loadAll(t.deps); all.L1!.outcomePending = true; await t.deps.stores.kv.set("alloc:assignments", JSON.stringify(all));
    expect((await startCall(t.deps, "L2", "sadhana")).status).toBe("ok");
  });
});

describe("sweep: CRM state, tier change, re-open (#2 #26 #4 #6 #25)", () => {
  it("a converted lead is closed in the sweep: no warning, no miss, no reassign", async () => {
    const t = await setup();
    await allocateLead(t.deps, "L1", { priority: "P1" });
    await t.crm.updateLead("L1", { converted: true } as never).catch(() => undefined);
    (await t.crm.getLead("L1") as { converted: boolean }).converted = true;
    t.notifier.notifications.length = 0;
    t.clock.advance(31 * 60_000);
    const out = await allocationSweep(t.deps);
    const a = (await loadAll(t.deps)).L1!;
    expect(a).toMatchObject({ closed: true, closedReason: "crm", missedBy: [] });
    expect(out).toMatchObject({ warned: 0, reassigned: 0 });
    expect(t.notifier.notifications).toHaveLength(0);
  });
  it("a Tier C lead upgraded to A moves to the A row with the 5 minute SLA", async () => {
    const t = await setup();
    const a0 = await allocateLead(t.deps, "L1", { priority: "P3" });
    expect(a0!.tier).toBe("C");
    gates(t, { L1: { outcome: "pass", priority: "P1" } });
    t.clock.advance(60_000);
    await allocationSweep(t.deps);
    const a = (await loadAll(t.deps)).L1!;
    expect(a.tier).toBe("A");
    expect(a.rowId).toBe("a_direct"); expect(a.rep).toBe("sadhana");
    expect(Date.parse(a.slaDueAt) - Date.parse(a.assignedAt)).toBe(5 * 60_000);
  });
  it("a lead closed as 'no longer Ready' is assigned again when it passes; a rep-closed one stays closed", async () => {
    const t = await setup();
    await allocateLead(t.deps, "L1", { priority: "P1" });
    gates(t, { L1: { outcome: "hold" } });
    await allocationSweep(t.deps);
    expect((await loadAll(t.deps)).L1).toMatchObject({ closed: true, closedReason: "not_ready" });
    gates(t, { L1: { outcome: "pass", priority: "P1" } }, ["L1"]);
    await allocationSweep(t.deps);
    const a = (await loadAll(t.deps)).L1!;
    expect(a.closed).toBeFalsy(); expect(a.rep).toBe("sadhana");
    await startCall(t.deps, "L1", "sadhana"); await setOutcome(t.deps, "L1", "not_fit", "x");
    expect((await loadAll(t.deps)).L1).toMatchObject({ closed: true, closedReason: "rep" });
    await allocationSweep(t.deps);
    expect((await loadAll(t.deps)).L1!.closed).toBe(true);
  });
});

describe("removed user and Zoho owner (#12 #16)", () => {
  it("a removed rep is skipped by allocation", async () => {
    const t = await setup();
    const c = await loadConfig(t.deps); c.reps.find((r) => r.key === "sadhana")!.email = "s@x.com"; await saveConfig(t.deps, c);
    await setRemoved(t.deps, "s@x.com", true);
    expect((await allocateLead(t.deps, "L1", { priority: "P1" }))!.rep).toBe("nafis");
  });
  it("Owner sync matches by email only (never by name) and refuses two Zoho users with one email", async () => {
    const t = await setup();
    await setZohoOwnerSync(t.deps, true, "m"); // a real Zoho write needs the sync on and a lead given out after it
    await allocateLead(t.deps, "L1", { priority: "P1" });
    t.crm.listUsers = async () => [{ id: "u1", name: "Sadhana", email: "a@x.com", active: true }, { id: "u2", name: "Sadhana", email: "b@x.com", active: true }] as never;
    await expect(syncZohoOwner(t.deps, "L1", "m")).rejects.toThrow("zoho_user_not_found"); // a matching name is not enough
    const c0 = await loadConfig(t.deps); c0.reps.find((r) => r.key === "sadhana")!.email = "a@x.com"; await saveConfig(t.deps, c0);
    t.crm.listUsers = async () => [{ id: "u1", name: "S", email: "a@x.com", active: true }, { id: "u3", name: "S2", email: "a@x.com", active: true }] as never;
    await expect(syncZohoOwner(t.deps, "L1", "m")).rejects.toThrow("zoho_user_ambiguous");
    t.crm.listUsers = async () => [{ id: "u1", name: "Sadhana", email: "a@x.com", active: true }, { id: "u2", name: "Sadhana", email: "b@x.com", active: true }] as never;
    const c = await loadConfig(t.deps); c.reps.find((r) => r.key === "sadhana")!.email = "b@x.com"; await saveConfig(t.deps, c);
    expect((await syncZohoOwner(t.deps, "L1", "m")).zohoOwnerSynced).toBe("u2");
  });
});

describe("hung notifier (#17)", () => {
  it("does not hold the lock: a call can start while the alert is still pending", async () => {
    const t = await setup();
    t.deps.notifier.notify = () => new Promise<void>(() => undefined);
    void allocateLead(t.deps, "L1", { priority: "P1" });
    await new Promise((r) => setTimeout(r, 50));
    const r = await Promise.race([startCall(t.deps, "L1", "sadhana"), new Promise((res) => setTimeout(() => res("blocked"), 1500))]);
    expect(r).toMatchObject({ status: "ok" });
  });
});

import { describe, expect, it } from "vitest";
import { allocateLead, allocationSweep, loadAll, loadConfig, saveConfig, startCall } from "../../src/services/allocation.js";
import { CALL_SUMMARY_VERSION, MIRROR_STATE_KEY } from "../../src/services/lead-mirror.js";
import { addWorkMinutes, defaultAllocConfig, normalizeDialNumber, slaAction, timers, workMinutesBetween, type Assignment } from "../../src/core/allocation.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

// 2026-11-24 is a Tuesday; 05:00Z = 10:30 IST (inside the default Mon-Sat 10:00-19:00 IST).
const setup = async (now = "2026-11-24T05:00:00.000Z") => {
  const t = makeTestDeps({ now });
  t.crm.addLead({ id: "L1", firstName: "Asha", lastName: "Rao", company: "Acme", leadSource: "Calendly", phone: "+919800000000", email: "a@acme.com" });
  const c = { ...previousAllocConfig(), enabled: true }; await saveConfig(t.deps, c);
  return t;
};
const gates = (t: Awaited<ReturnType<typeof setup>>, g: Record<string, { outcome: string; priority?: string } | undefined>, fresh: string[] = []) => {
  const r = t.deps.stores.research as unknown as { forLeads: unknown; leadIdsByGate: unknown };
  r.leadIdsByGate = async () => fresh;
  r.forLeads = async (ids: string[]) => Object.fromEntries(ids.filter((id) => g[id]).map((id) => [id, [{ status: "done", gate: { reasons: [], ...g[id] }, requestedAt: "2026-11-24T04:00:00.000Z", completedAt: "2026-11-24T04:30:00.000Z" }]]));
};
const setLead = async (t: Awaited<ReturnType<typeof setup>>, id: string, patch: Record<string, unknown>) => { await t.crm.updateLead(id, patch as never); };
const msTo = (t: Awaited<ReturnType<typeof setup>>, iso: string) => Date.parse(iso) - t.clock.now().getTime();

describe("#1 closed in CRM = converted or excluded status only", () => {
  it("a lead the rep moved to Contacted / Pre-Qualified keeps its open assignment", async () => {
    const t = await setup();
    await allocateLead(t.deps, "L1", { priority: "P1" });
    await setLead(t, "L1", { legacyStatus: "Contacted" });
    t.clock.advance(60_000);
    await allocationSweep(t.deps);
    expect((await loadAll(t.deps)).L1).toMatchObject({ rep: "sadhana" });
    expect((await loadAll(t.deps)).L1!.closed).toBeFalsy();
  });
  it("a Junk lead is closed; allocateLead still assigns a Ready lead with a non-included status", async () => {
    const t = await setup();
    t.crm.addLead({ id: "L2", firstName: "B", lastName: "C", company: "Beta", leadSource: "Calendly", phone: "+919800000001", legacyStatus: "Pre-Qualified" } as never);
    expect(await allocateLead(t.deps, "L2", { priority: "P1" })).not.toBeNull();
    await allocateLead(t.deps, "L1", { priority: "P1" });
    await setLead(t, "L1", { legacyStatus: "Junk Lead" });
    t.clock.advance(60_000);
    await allocationSweep(t.deps);
    expect((await loadAll(t.deps)).L1).toMatchObject({ closed: true, closedReason: "crm" });
    expect((await loadAll(t.deps)).L2!.closed).toBeFalsy();
  });
});

describe("#2 tier upgrade counts the other open leads, not itself", () => {
  it("a B to A upgrade stays with the same rep when only the other A leads fill 2 of 3 slots", async () => {
    const t = await setup();
    t.crm.addLead({ id: "L2", firstName: "B", lastName: "C", company: "Beta", leadSource: "Calendly", phone: "+919800000001" });
    t.crm.addLead({ id: "L3", firstName: "D", lastName: "E", company: "Gamma", leadSource: "Calendly", phone: "+919800000002" });
    const c = await loadConfig(t.deps); c.reps.find((r) => r.key === "sadhana")!.limits.A = 3; await saveConfig(t.deps, c);
    await allocateLead(t.deps, "L1", { priority: "P2" }); // Tier B, "Tier B website" row: sadhana
    await allocateLead(t.deps, "L2", { priority: "P1" }); await allocateLead(t.deps, "L3", { priority: "P1" });
    expect((await loadAll(t.deps)).L1).toMatchObject({ tier: "B", rep: "sadhana" });
    gates(t, { L1: { outcome: "pass", priority: "P1" }, L2: { outcome: "pass", priority: "P1" }, L3: { outcome: "pass", priority: "P1" } });
    t.clock.advance(60_000);
    await allocationSweep(t.deps);
    const a = (await loadAll(t.deps)).L1!;
    expect(a).toMatchObject({ tier: "A", rowId: "a_direct", rep: "sadhana" });
    expect(a.log.filter((e) => e.kind === "reassigned").every((e) => e.rep === "sadhana")).toBe(true);
  });
});

describe("#5 #9 CRM check reads the lead mirror; deleted leads close, read failures never do", () => {
  const mirror = async (t: Awaited<ReturnType<typeof setup>>, rows: Record<string, unknown>[]) => {
    await t.deps.stores.leadMirror!.upsertMany(rows as never, t.clock.now().toISOString());
    await t.deps.stores.kv.set(MIRROR_STATE_KEY, JSON.stringify({ fullLoadCompletedAt: t.clock.now().toISOString(), lastSyncAt: t.clock.now().toISOString(), callSummaryVersion: CALL_SUMMARY_VERSION }));
  };
  it("with the mirror ready the sweep makes no live Zoho read for leads it holds, and closes a Junk one", async () => {
    const t = await setup();
    await allocateLead(t.deps, "L1", { priority: "P1" });
    await mirror(t, [{ id: "L1", lastName: "Rao", rawStatus: "Junk Lead", converted: false, createdAt: "2026-11-24T04:00:00.000Z", modifiedAt: "2026-11-24T05:00:00.000Z" }]);
    let reads = 0; const orig = t.crm.getLead.bind(t.crm); t.crm.getLead = (async (id: string) => { reads++; return orig(id); }) as never;
    t.clock.advance(60_000);
    await allocationSweep(t.deps);
    expect(reads).toBe(0);
    expect((await loadAll(t.deps)).L1).toMatchObject({ closed: true, closedReason: "crm" });
  });
  it("a lead missing from the mirror and null in Zoho is closed on the second sweep, with no miss and no reassign", async () => {
    const t = await setup();
    await allocateLead(t.deps, "L1", { priority: "P1" });
    await mirror(t, [{ id: "OTHER", lastName: "X", createdAt: "2026-11-24T04:00:00.000Z", modifiedAt: "2026-11-24T05:00:00.000Z" }]);
    t.crm.getLead = (async (id: string) => (id === "L1" ? null : null)) as never;
    t.clock.advance(60_000);
    await allocationSweep(t.deps);
    expect((await loadAll(t.deps)).L1!.closed).toBeFalsy(); // one null read is not enough
    await mirror(t, [{ id: "OTHER", lastName: "X", createdAt: "2026-11-24T04:00:00.000Z", modifiedAt: "2026-11-24T05:00:00.000Z" }]);
    t.clock.advance(60_000);
    await allocationSweep(t.deps);
    const a = (await loadAll(t.deps)).L1!;
    expect(a).toMatchObject({ closed: true, closedReason: "crm", missedBy: [] });
    expect(a.log.some((e) => e.kind === "miss")).toBe(false);
  });
  it("a failed Zoho read (throws) never closes the lead", async () => {
    const t = await setup();
    await allocateLead(t.deps, "L1", { priority: "P1" });
    await mirror(t, [{ id: "OTHER", lastName: "X", createdAt: "2026-11-24T04:00:00.000Z", modifiedAt: "2026-11-24T05:00:00.000Z" }]);
    t.crm.getLead = (async () => { throw new Error("zoho 429"); }) as never;
    for (let i = 0; i < 3; i++) { t.clock.advance(60_000); await allocationSweep(t.deps); }
    expect((await loadAll(t.deps)).L1!.closed).toBeFalsy();
  });
  it("without a ready mirror the live check runs at most every 15 minutes", async () => {
    const t = await setup();
    await allocateLead(t.deps, "L1", { priority: "P1" });
    let reads = 0; const orig = t.crm.getLead.bind(t.crm); t.crm.getLead = (async (id: string) => { reads++; return orig(id); }) as never;
    for (let i = 0; i < 5; i++) { t.clock.advance(60_000); await allocationSweep(t.deps); }
    expect(reads).toBe(1);
  });
});

describe("#6 a lead that left Ready and came back keeps its row", () => {
  it("calls, first call and misses survive the re-open", async () => {
    const t = await setup();
    await allocateLead(t.deps, "L1", { priority: "P1" });
    await startCall(t.deps, "L1", "sadhana");
    const first = (await loadAll(t.deps)).L1!.firstCallAt;
    gates(t, { L1: { outcome: "hold" } });
    await allocationSweep(t.deps);
    expect((await loadAll(t.deps)).L1).toMatchObject({ closed: true, closedReason: "not_ready" });
    gates(t, { L1: { outcome: "pass", priority: "P1" } }, ["L1"]);
    t.clock.advance(60_000);
    await allocationSweep(t.deps);
    const a = (await loadAll(t.deps)).L1!;
    expect(a.closed).toBeFalsy();
    expect(a.calls).toHaveLength(1); expect(a.firstCallAt).toBe(first); expect(a.rep).toBe("sadhana");
    expect(a.log.some((e) => e.kind === "reopened")).toBe(true);
  });
  it("an uncalled lead re-opens with a fresh timer but keeps missedBy", async () => {
    const t = await setup();
    await allocateLead(t.deps, "L1", { priority: "P1" });
    const all = await loadAll(t.deps); all.L1!.missedBy = ["sadhana"]; await t.deps.stores.kv.set("alloc:assignments", JSON.stringify(all));
    gates(t, { L1: { outcome: "hold" } });
    await allocationSweep(t.deps);
    gates(t, { L1: { outcome: "pass", priority: "P1" } }, ["L1"]);
    t.clock.advance(60_000);
    await allocationSweep(t.deps);
    const a = (await loadAll(t.deps)).L1!;
    expect(a.closed).toBeFalsy(); expect(a.missedBy).toEqual(["sadhana"]); expect(a.rep).not.toBe("sadhana"); expect(a.rep).not.toBeNull();
  });
});

describe("#19 SLA clock runs only in working hours (Mon-Sat 10:00-19:00 IST)", () => {
  it("timers(): default config is Mon-Sat 10-19", () => {
    expect(previousAllocConfig().workHours).toEqual({ days: [1, 2, 3, 4, 5, 6], startHour: 10, endHour: 19 });
  });
  it("a Tier A lead at 23:00 IST Saturday starts at Monday 10:00 IST and is not reassigned overnight or on Sunday", async () => {
    const t = await setup("2026-11-28T17:30:00.000Z"); // Sat 23:00 IST
    const a0 = (await allocateLead(t.deps, "L1", { priority: "P1" }))!;
    expect(a0.slaStartAt).toBe("2026-11-30T04:30:00.000Z"); // Mon 10:00 IST
    expect(a0.slaDueAt).toBe("2026-11-30T04:35:00.000Z");
    expect(a0.reassignAt).toBe("2026-11-30T05:00:00.000Z");
    t.notifier.notifications.length = 0;
    for (let h = 1; h <= 30; h++) { t.clock.advance(3_600_000); expect(await allocationSweep(t.deps)).toMatchObject({ warned: 0, reassigned: 0 }); }
    expect((await loadAll(t.deps)).L1).toMatchObject({ rep: "sadhana", missedBy: [] });
    expect(t.notifier.notifications).toHaveLength(0);
    t.clock.set("2026-11-30T04:50:00.000Z"); // Mon 10:20 IST: 20 of 30 working minutes, no reassign yet
    expect((await allocationSweep(t.deps)).reassigned).toBe(0);
    t.clock.set("2026-11-30T05:01:00.000Z");
    expect((await allocationSweep(t.deps)).reassigned).toBe(1);
    expect((await loadAll(t.deps)).L1!.missedBy).toEqual(["sadhana"]);
  });
  it("time is counted across the end of the day: 18:50 + 30 min = next day 10:20", () => {
    const h = { days: [1, 2, 3, 4, 5, 6], startHour: 10, endHour: 19 };
    const t = Date.parse("2026-11-24T13:20:00.000Z"); // Tue 18:50 IST
    expect(new Date(addWorkMinutes(t, 30, h)).toISOString()).toBe("2026-11-25T04:50:00.000Z"); // Wed 10:20 IST
    expect(workMinutesBetween(t, Date.parse("2026-11-25T04:50:00.000Z"), h)).toBe(30);
    // Saturday 18:50 + 30 min skips Sunday: Monday 10:20 IST
    expect(new Date(addWorkMinutes(Date.parse("2026-11-28T13:20:00.000Z"), 30, h)).toISOString()).toBe("2026-11-30T04:50:00.000Z");
  });
  it("Tier C (same day) due at 19:00 IST in hours, next working day when assigned in the last hour or on Sunday", () => {
    const h = { days: [1, 2, 3, 4, 5, 6], startHour: 10, endHour: 19 };
    const c = previousAllocConfig().rows.find((r) => r.id === "c_all")!;
    expect(timers(c, new Date("2026-11-24T05:00:00Z"), h).slaDueAt).toBe("2026-11-24T13:30:00.000Z"); // Tue 19:00 IST
    expect(timers(c, new Date("2026-11-24T12:45:00Z"), h).slaDueAt).toBe("2026-11-25T13:30:00.000Z"); // Tue 18:15 IST -> Wed 19:00
    expect(timers(c, new Date("2026-11-29T06:00:00Z"), h).slaDueAt).toBe("2026-11-30T13:30:00.000Z"); // Sunday -> Mon 19:00
  });
  it("without working hours the timers are wall-clock (old behaviour)", () => {
    const row = previousAllocConfig().rows[0]!;
    expect(timers(row, new Date("2026-11-28T17:30:00Z")).reassignAt).toBe("2026-11-28T18:00:00.000Z");
  });
  it("slaAction warn fractions use working minutes", () => {
    const h = { days: [1, 2, 3, 4, 5, 6], startHour: 10, endHour: 19 };
    const row = previousAllocConfig().rows[0]!;
    const tm = timers(row, new Date("2026-11-28T17:30:00Z"), h);
    const a = { assignedAt: "2026-11-28T17:30:00.000Z", ...tm, rep: "sadhana", missedBy: [], warned: {}, calls: [], log: [] } as unknown as Assignment;
    expect(slaAction(a, new Date("2026-11-29T05:00:00Z"), h)).toBe("none"); // Sunday midday
    expect(slaAction(a, new Date("2026-11-30T04:55:00Z"), h)).toBe("warn_manager");
  });
});

describe("#20 dial number", () => {
  it.each([
    ["98765 43210 / 98765 43211", "9876543210"],
    ["98765 43210, 99999 11111", "9876543210"],
    ["+91 98765 43210 ext 12", "+919876543210"],
    ["+91 (0) 98765-43210 x 4", "+919876543210"],
    ["00919876543210", "+919876543210"],
    ["N/A 12", ""],
    ["", ""],
    ["12345", ""],
    ["N/A / 98765 43210", "9876543210"],
  ])("%s -> %s", (raw, want) => { expect(normalizeDialNumber(raw)).toBe(want); });
  it("startCall returns no_phone for an invalid phone and logs nothing; uses the first number otherwise", async () => {
    const t = await setup();
    await allocateLead(t.deps, "L1", { priority: "P1" });
    await setLead(t, "L1", { phone: "N/A 12" });
    expect((await startCall(t.deps, "L1", "sadhana")).status).toBe("no_phone");
    expect((await loadAll(t.deps)).L1!.calls).toHaveLength(0);
    await setLead(t, "L1", { phone: "98765 43210 / 98765 43211" });
    const r = await startCall(t.deps, "L1", "sadhana");
    expect(r).toMatchObject({ status: "ok", dialUrl: "tel:9876543210" });
  });
});

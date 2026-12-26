import { describe, expect, it } from "vitest";
import { allocateLead, allocationSweep, repairZohoCallers, groupNotes, handOutQueue, HAND_OUT_MAX, loadAll, loadConfig, saveConfig, withoutBookedCalls, zohoCallsSince, type Note } from "../../src/services/allocation.js";
import { CALL_SUMMARY_VERSION, MIRROR_STATE_KEY } from "../../src/services/lead-mirror.js";
import { calledBeforeGiven, defaultAllocConfig, type Assignment } from "../../src/core/allocation.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

// 2026-11-24 is a Tuesday; 05:00Z = 10:30 IST (inside the default Mon-Sat 10:00-19:00 IST).
const NOW = "2026-11-24T05:00:00.000Z";
const DIRECT = ["sadhana", "nafis", "prateek", "ravi"]; // the people of the "Tier A direct enquiry" row in the test rules

const setup = async () => {
  const t = makeTestDeps({ now: NOW });
  await saveConfig(t.deps, { ...previousAllocConfig(), enabled: true });
  await t.deps.stores.kv.set(MIRROR_STATE_KEY, JSON.stringify({ fullLoadCompletedAt: NOW, lastSyncAt: NOW, callSummaryVersion: CALL_SUMMARY_VERSION })); // the copy of Zoho is loaded and up to date
  return t;
};
type T = Awaited<ReturnType<typeof setup>>;
const addLeads = (t: T, n: number) => { for (let i = 1; i <= n; i++) t.crm.addLead({ id: `L${i}`, firstName: `N${i}`, lastName: "Rao", company: `Co${i}`, leadSource: "Calendly", phone: `+9198000000${String(i).padStart(2, "0")}`, email: `n${i}@x.com` }); };
const setStatus = async (t: T, status: "active" | "leave", keys = DIRECT) => {
  const c = await loadConfig(t.deps);
  for (const r of c.reps) if (keys.includes(r.key)) r.status = status;
  await saveConfig(t.deps, c);
};
/** Everyone in the row on leave: each lead allocated now lands in the manager queue. */
const queueUp = async (t: T, n: number) => {
  addLeads(t, n);
  await setStatus(t, "leave");
  for (let i = 1; i <= n; i++) await allocateLead(t.deps, `L${i}`, { priority: "P1" });
  await setStatus(t, "active");
};
const mirror = async (t: T, rows: Array<{ id: string; createdAt?: string; calls?: { first: string; last: string }; none?: object }>) => {
  await t.deps.stores.leadMirror!.upsertMany(rows.map((r) => ({
    id: r.id, lastName: "Rao", converted: false, ...(r.createdAt ? { createdAt: r.createdAt } : {}), modifiedAt: NOW,
    ...(r.calls ? { zohoCalls: { count: 1, first: r.calls.first, last: r.calls.last } } : {}), ...(r.none ? { zohoCalls: { count: 0, first: null, last: null, ...r.none } } : {}),
  })) as never, NOW);
};
const board = async (t: T) => Object.values(await loadAll(t.deps)).filter((a) => !a.rep && !a.closed && !a.firstCallAt);

describe("created time of the lead on its assignment", () => {
  it("is taken from the copy of Zoho when the single-lead read does not carry it", async () => {
    const t = await setup(); addLeads(t, 1);
    await mirror(t, [{ id: "L1", createdAt: "2026-11-23T09:00:00.000Z" }]);
    await allocateLead(t.deps, "L1", { priority: "P1" });
    expect((await loadAll(t.deps)).L1!.createdAt).toBe("2026-11-23T09:00:00.000Z");
  });
  it("the sweep fills it in for an assignment that was made without it (the live ones)", async () => {
    const t = await setup(); addLeads(t, 1);
    await allocateLead(t.deps, "L1", { priority: "P1" });
    expect((await loadAll(t.deps)).L1!.createdAt).toBeUndefined();
    await mirror(t, [{ id: "L1", createdAt: "2026-11-23T09:00:00.000Z" }]);
    t.clock.advance(60_000); await allocationSweep(t.deps);
    expect((await loadAll(t.deps)).L1!.createdAt).toBe("2026-11-23T09:00:00.000Z");
  });
  it("calls count from the created time, but never from before the auto-assign window", () => {
    const base = { assignedAt: "2026-12-04T05:00:00.000Z", log: [{ at: "2026-12-04T05:00:00.000Z", kind: "assigned" as const }] };
    expect(zohoCallsSince({ ...base, createdAt: "2026-12-03T05:00:00.000Z" })).toBe(Date.parse("2026-12-03T05:00:00.000Z"));
    expect(zohoCallsSince({ ...base, createdAt: "2026-03-01T05:00:00.000Z" })).toBe(Date.parse("2026-12-02T05:00:00.000Z")); // an old lead: only recent calls
    expect(zohoCallsSince(base)).toBe(Date.parse(base.assignedAt)); // created time unknown: from when it was given out, as before
  });
});

describe("Zoho calls and who gets the credit", () => {
  it("a Zoho call is credited to the person Zoho says made it, not to whoever holds the lead (21 Dec: Prateek's call showed as Hemlata's)", async () => {
    const t = await setup(); addLeads(t, 2);
    await mirror(t, [{ id: "L1", createdAt: "2026-11-24T04:00:00.000Z" }, { id: "L2", createdAt: "2026-11-24T04:00:00.000Z" }]);
    await allocateLead(t.deps, "L1", { priority: "P1" });
    await allocateLead(t.deps, "L2", { priority: "P1" });
    const holder = (await loadAll(t.deps)).L1!.rep!;
    const other = DIRECT.find((k) => k !== holder)!;
    // Live reps carry only an email: the caller is matched through the Zoho users list.
    const c = await loadConfig(t.deps);
    const rep = c.reps.find((r) => r.key === other)!;
    rep.email = `${other}@x.com`; delete rep.zohoUserId;
    await saveConfig(t.deps, c);
    t.crm.addUser({ id: "Z_OTHER", name: other, email: `${other.toUpperCase()}@x.com`, role: "salesperson" } as never);
    const at = "2026-11-24T05:10:00.000Z";
    await t.deps.stores.leadMirror!.upsertMany([
      { id: "L1", lastName: "Rao", converted: false, createdAt: "2026-11-24T04:00:00.000Z", modifiedAt: NOW, zohoCalls: { count: 1, first: at, last: at, lastBy: "Z_OTHER" } },
      { id: "L2", lastName: "Rao", converted: false, createdAt: "2026-11-24T04:00:00.000Z", modifiedAt: NOW, zohoCalls: { count: 1, first: at, last: at, lastBy: "Z_UNKNOWN" } },
    ] as never, NOW);
    t.clock.advance(20 * 60_000); await allocationSweep(t.deps);
    const all = await loadAll(t.deps);
    expect(all.L1!.calls).toEqual([{ id: `zoho:${at}`, at, rep: other, source: "zoho" }]);
    expect(all.L2!.calls).toEqual([{ id: `zoho:${at}`, at, source: "zoho" }]); // caller not a known rep: nobody credited
    // Repair of calls credited the old way (to the holder): report first, then fix the call and its history line.
    const saved = await loadAll(t.deps);
    saved.L1!.calls[0]!.rep = holder;
    const line = saved.L1!.log.find((e) => e.kind === "call")!; line.rep = holder;
    await t.deps.stores.kv.set("alloc:assignments", JSON.stringify(saved));
    const dry = await repairZohoCallers(t.deps, false);
    expect(dry).toMatchObject({ applied: false, wrong: 1, fixed: 0, samples: [{ leadId: "L1", was: holder, now: other }] });
    expect(await repairZohoCallers(t.deps, true)).toMatchObject({ fixed: 1 });
    const fixed = (await loadAll(t.deps)).L1!;
    expect(fixed.calls[0]!.rep).toBe(other);
    expect(fixed.log.find((e) => e.kind === "call")!.rep).toBe(other);
    expect(await repairZohoCallers(t.deps, false)).toMatchObject({ wrong: 0 });
  });
  it("counts from when the lead last became Ready again, not from its first assignment months ago", () => {
    const a = { assignedAt: "2026-11-30T05:00:00.000Z", createdAt: "2026-09-01T05:00:00.000Z", log: [{ at: "2026-10-01T05:00:00.000Z", kind: "assigned" as const }, { at: "2026-11-30T05:00:00.000Z", kind: "reopened" as const }] };
    expect(zohoCallsSince(a)).toBe(Date.parse("2026-11-28T05:00:00.000Z")); // 2 days before the reopening
  });
  it("a call made before the lead was given to the person is not theirs: no rep on it, and out of their speed numbers", async () => {
    const t = await setup(); addLeads(t, 1);
    await mirror(t, [{ id: "L1", createdAt: "2026-11-24T04:00:00.000Z" }]);
    await allocateLead(t.deps, "L1", { priority: "P1" }); // given to a rep at 05:00
    await mirror(t, [{ id: "L1", createdAt: "2026-11-24T04:00:00.000Z", calls: { first: "2026-11-24T04:20:00.000Z", last: "2026-11-24T04:20:00.000Z" } }]);
    t.clock.advance(60_000); await allocationSweep(t.deps);
    const a = (await loadAll(t.deps)).L1!;
    expect(a.firstCallAt).toBe("2026-11-24T04:20:00.000Z");
    expect(a.calls).toEqual([{ id: "zoho:2026-11-24T04:20:00.000Z", at: "2026-11-24T04:20:00.000Z", source: "zoho" }]);
    expect(calledBeforeGiven(a)).toBe(true);
    // a call after they had it still counts for them
    const b = { ...a, firstCallAt: "2026-11-24T05:10:00.000Z", calls: [{ id: "x", at: "2026-11-24T05:10:00.000Z", rep: "sadhana", source: "zoho" as const }] } as Assignment;
    expect(calledBeforeGiven(b)).toBe(false);
  });
});

describe("call summaries made under older rules (missed calls counted as calls)", () => {
  const called = { createdAt: "2026-11-24T04:00:00.000Z", calls: { first: "2026-11-24T04:20:00.000Z", last: "2026-11-24T04:20:00.000Z" } };
  it("are not acted on until a full call read under the current rules: the lead stays in the queue and the hand-out refuses", async () => {
    const t = await setup(); await queueUp(t, 1);
    await t.deps.stores.kv.set(MIRROR_STATE_KEY, JSON.stringify({ fullLoadCompletedAt: NOW, lastSyncAt: NOW, callSummaryVersion: CALL_SUMMARY_VERSION - 1 }));
    await mirror(t, [{ id: "L1", ...called }]);
    t.clock.advance(60_000); await allocationSweep(t.deps);
    expect((await loadAll(t.deps)).L1!.firstCallAt).toBeUndefined();
    expect((await handOutQueue(t.deps, { apply: false, by: "m" })).callsChecked).toBe(false);
    await expect(handOutQueue(t.deps, { apply: true, by: "m" })).rejects.toThrow("calls_unchecked");
  });
  it("a queued lead marked called from an old summary goes back to the queue once the current summary shows no call", async () => {
    const t = await setup(); await queueUp(t, 2);
    await mirror(t, [{ id: "L1", ...called }, { id: "L2", ...called }]);
    t.clock.advance(60_000); await allocationSweep(t.deps);
    expect(await board(t)).toHaveLength(0);
    // Re-read: L1's only "call" was a missed call (no call now); L2 was really called.
    await mirror(t, [{ id: "L1", createdAt: called.createdAt, none: { missed: { count: 1, last: called.calls.last } } }, { id: "L2", ...called }]);
    t.clock.advance(60_000); await allocationSweep(t.deps);
    const all = await loadAll(t.deps);
    expect(all.L1).toMatchObject({ rep: null, calls: [] });
    expect(all.L1!.firstCallAt).toBeUndefined();
    expect(all.L2!.firstCallAt).toBe(called.calls.first);
    expect((await board(t)).map((a) => a.leadId)).toEqual(["L1"]);
  });
  it("one marked called from a booked call nobody made stays as stored (nobody gets it), and reads as not called in the reports", async () => {
    const t = await setup(); await queueUp(t, 2);
    await mirror(t, [{ id: "L1", ...called }, { id: "L2", ...called }]);
    t.clock.advance(60_000); await allocationSweep(t.deps);
    const before = await loadAll(t.deps);
    await mirror(t, [{ id: "L1", createdAt: called.createdAt, none: { booked: [{ at: called.calls.last, madeAt: null }] } }, { id: "L2", createdAt: called.createdAt, none: {} }]); // L2's was cancelled
    for (let i = 0; i < 3; i++) { t.clock.advance(60_000); await allocationSweep(t.deps); }
    const all = await loadAll(t.deps);
    for (const id of ["L1", "L2"]) expect(all[id]).toMatchObject({ rep: null, firstCallAt: before[id]!.firstCallAt, calls: before[id]!.calls });
    expect(await board(t)).toHaveLength(0);
    for (const a of await withoutBookedCalls(t.deps, Object.values(all))) expect(a.firstCallAt).toBeUndefined();
    await mirror(t, [{ id: "L1", ...called }]);
    expect((await withoutBookedCalls(t.deps, [all.L1!]))[0]).toBe(all.L1); // a real call: as stored
  });
  it("is not repaired while the summaries are old, and a lead a person called is never put back", async () => {
    const t = await setup(); await queueUp(t, 1);
    await mirror(t, [{ id: "L1", ...called }]);
    t.clock.advance(60_000); await allocationSweep(t.deps);
    await t.deps.stores.kv.set(MIRROR_STATE_KEY, JSON.stringify({ fullLoadCompletedAt: NOW, lastSyncAt: NOW, callSummaryVersion: CALL_SUMMARY_VERSION - 1 }));
    await mirror(t, [{ id: "L1", createdAt: called.createdAt }]);
    t.clock.advance(60_000); await allocationSweep(t.deps);
    expect((await loadAll(t.deps)).L1!.firstCallAt).toBe(called.calls.first); // untouched until the full read is done
  });
});

describe("one message per person when many leads share a deadline", () => {
  const note = (repKey: string | null, i: number, group = "remind"): Note => ({ repKey, leadId: `L${i}`, msg: `one ${i}`, group, many: (n) => `${n} leads` });
  it("more than 3 of a kind to one person become one message; 3 or fewer stay as they are; other people and kinds are separate", () => {
    const q = [...[1, 2, 3, 4].map((i) => note("ravi", i)), ...[5, 6, 7].map((i) => note("madhu", i)), note("ravi", 8, "moved"), { repKey: "ravi", leadId: "L9", msg: "plain" } as Note];
    const out = groupNotes(q);
    expect(out.map((n) => n.msg).sort()).toEqual(["4 leads", "one 5", "one 6", "one 7", "one 8", "plain"].sort());
    expect(out.find((n) => n.msg === "4 leads")).toMatchObject({ repKey: "ravi", leadId: "L1" });
  });
});

describe("the sweep and a lead in the manager queue", () => {
  it("a queued lead already called in Zoho before its last move leaves the queue (first call counted, nobody given it)", async () => {
    const t = await setup(); await queueUp(t, 2);
    expect(await board(t)).toHaveLength(2);
    t.clock.advance(3 * 3_600_000); // the queued lead sat for hours: assignedAt is the time it was queued
    await mirror(t, [
      { id: "L1", createdAt: "2026-11-24T04:00:00.000Z", calls: { first: "2026-11-24T04:20:00.000Z", last: "2026-11-24T04:20:00.000Z" } }, // called before it was queued
      { id: "L2", createdAt: "2026-11-24T04:00:00.000Z" },
    ]);
    await allocationSweep(t.deps);
    const all = await loadAll(t.deps);
    expect(all.L1).toMatchObject({ rep: null, firstCallAt: "2026-11-24T04:20:00.000Z" });
    expect(all.L1!.outcomePending).toBeUndefined(); // nobody held it: no outcome is asked of anyone
    expect(all.L1!.calls).toEqual([{ id: "zoho:2026-11-24T04:20:00.000Z", at: "2026-11-24T04:20:00.000Z", source: "zoho" }]);
    expect(all.L2!.firstCallAt).toBeUndefined();
    expect((await board(t)).map((a) => a.leadId)).toEqual(["L2"]);
  });
  it("a call from before the lead came in does not count", async () => {
    const t = await setup(); await queueUp(t, 1);
    await mirror(t, [{ id: "L1", createdAt: "2026-11-24T04:30:00.000Z", calls: { first: "2026-11-24T03:00:00.000Z", last: "2026-11-24T03:00:00.000Z" } }]);
    t.clock.advance(60_000); await allocationSweep(t.deps);
    expect((await loadAll(t.deps)).L1!.firstCallAt).toBeUndefined();
  });
});

describe("handing out the manager queue", () => {
  it("preview changes nothing (not even a back-filled created time or a counted Zoho call) and says who would get what", async () => {
    const t = await setup(); await queueUp(t, 3);
    await mirror(t, [{ id: "L1", createdAt: "2026-11-24T04:00:00.000Z", calls: { first: "2026-11-24T04:20:00.000Z", last: "2026-11-24T04:20:00.000Z" } }, { id: "L2", createdAt: "2026-11-24T04:00:00.000Z" }, { id: "L3", createdAt: "2026-11-24T04:00:00.000Z" }]);
    const before = JSON.stringify(await loadAll(t.deps));
    const p = await handOutQueue(t.deps, { apply: false, by: "Manager" });
    expect(p).toMatchObject({ applied: false, callsChecked: true, waiting: 3, alreadyCalled: 1, handedOut: 2, stillWaiting: 0, capped: false, leads: [] });
    expect(p.byRep.reduce((n, r) => n + r.total, 0)).toBe(2);
    expect(JSON.stringify(await loadAll(t.deps))).toBe(before);
  });
  it("without the copy of Zoho it hands nothing out: the preview says calls were not checked, the real run is refused and nothing changes", async () => {
    for (const how of ["not ready", "read fails"]) {
      const t = await setup(); await queueUp(t, 2);
      if (how === "not ready") await t.deps.stores.kv.set(MIRROR_STATE_KEY, JSON.stringify({}));
      else (t.deps.stores.leadMirror as unknown as { query: unknown }).query = async () => { throw new Error("db down"); };
      const before = JSON.stringify(await loadAll(t.deps));
      expect(await handOutQueue(t.deps, { apply: false, by: "M" })).toMatchObject({ callsChecked: false, waiting: 2, handedOut: 0, stillWaiting: 2 });
      await expect(handOutQueue(t.deps, { apply: true, by: "M" })).rejects.toMatchObject({ message: "calls_unchecked", status: 409 });
      expect(JSON.stringify(await loadAll(t.deps)), how).toBe(before);
    }
  });
  it("a second go after everything was handed out does nothing, and leaves a closed lead exactly as it was", async () => {
    const t = await setup(); await queueUp(t, 3);
    const all = await loadAll(t.deps); all.L1!.closed = true; const closedBefore = JSON.stringify(all.L1); await t.deps.stores.kv.set("alloc:assignments", JSON.stringify(all));
    expect(await handOutQueue(t.deps, { apply: true, by: "M" })).toMatchObject({ waiting: 2, handedOut: 2 });
    const again = await handOutQueue(t.deps, { apply: true, by: "M" });
    expect(again).toMatchObject({ waiting: 0, handedOut: 0, leads: [] });
    expect(JSON.stringify((await loadAll(t.deps)).L1)).toBe(closedBefore);
  });
  it("on the real default plan: preview and real run agree, daily caps hold, overflow goes to the row's overflow people, one message per person", async () => {
    const t = makeTestDeps({ now: NOW });
    await saveConfig(t.deps, { ...defaultAllocConfig(), enabled: true });
    await t.deps.stores.kv.set(MIRROR_STATE_KEY, JSON.stringify({ fullLoadCompletedAt: NOW, lastSyncAt: NOW, callSummaryVersion: CALL_SUMMARY_VERSION }));
    const B_META = ["prateek", "ravi", "debesh", "narpat", "hemlata", "madhu"];
    for (let i = 1; i <= 40; i++) t.crm.addLead({ id: `M${i}`, firstName: `N${i}`, lastName: "Rao", company: `Co${i}`, leadSource: "ig", phone: `+9198000000${String(i).padStart(2, "0")}`, email: `m${i}@x.com` });
    await setStatus(t, "leave", B_META);
    for (let i = 1; i <= 40; i++) await allocateLead(t.deps, `M${i}`, { priority: "P2" }); // Tier B, Meta row
    await setStatus(t, "active", B_META);
    expect((await board(t)).length).toBe(40);
    const sent: string[] = [];
    (t.deps.notifier as unknown as { notify: (to: string, msg: string) => Promise<void> }).notify = async (to, msg) => { sent.push(`${to}|${msg}`); };
    const preview = await handOutQueue(t.deps, { apply: false, by: "M" });
    const done = await handOutQueue(t.deps, { apply: true, by: "M" });
    expect(done.byRep).toEqual(preview.byRep);
    expect(done).toMatchObject({ handedOut: 40, stillWaiting: 0 });
    for (const r of done.byRep) expect(B_META).toContain(r.rep);
    for (const k of ["debesh", "narpat", "hemlata"]) expect(done.byRep.find((r) => r.rep === k)?.total ?? 0).toBeLessThanOrEqual(5); // 4.5 a day: 5 on the 24th
    expect(sent.length).toBe(done.byRep.length);
  }, 60_000);
  it("hands out by the row's rules, logs who did it, uses the same-day timer and sends one message per person", async () => {
    const t = await setup(); await queueUp(t, 4);
    const sent: string[] = [];
    (t.deps.notifier as unknown as { notify: (to: string, msg: string) => Promise<void> }).notify = async (to, msg) => { sent.push(`${to}|${msg}`); };
    const r = await handOutQueue(t.deps, { apply: true, by: "Manager" });
    expect(r).toMatchObject({ applied: true, waiting: 4, handedOut: 4, stillWaiting: 0 });
    const all = await loadAll(t.deps);
    for (const id of ["L1", "L2", "L3", "L4"]) {
      const a = all[id]!;
      expect(DIRECT).toContain(a.rep);
      expect(a.log.at(-1)).toMatchObject({ kind: "assigned", rep: a.rep, by: "Manager", reason: "Handed out from the manager queue" });
      expect(Date.parse(a.reassignAt)).toBeGreaterThan(Date.parse(NOW) + 3 * 3_600_000); // end of the working day, not 30 minutes
    }
    expect(sent.length).toBe(r.byRep.length);
    expect(sent.length).toBeLessThanOrEqual(4);
    expect(await board(t)).toHaveLength(0);
  });
  it("ignores earlier misses but keeps open limits: what nobody can take stays queued", async () => {
    const t = await setup(); await queueUp(t, 3);
    const c = await loadConfig(t.deps);
    for (const r of c.reps) if (r.key === "sadhana") r.limits.A = 2; // only Sadhana is left, with room for 2
    for (const r of c.reps) if (DIRECT.includes(r.key) && r.key !== "sadhana") r.status = "leave";
    await saveConfig(t.deps, c);
    const all = await loadAll(t.deps); for (const a of Object.values(all)) a.missedBy = ["sadhana"]; await t.deps.stores.kv.set("alloc:assignments", JSON.stringify(all));
    const r = await handOutQueue(t.deps, { apply: true, by: "Manager" });
    expect(r).toMatchObject({ handedOut: 2, stillWaiting: 1 });
    expect(r.byRep).toEqual([{ rep: "sadhana", name: "Sadhana", A: 2, B: 0, C: 0, total: 2 }]);
    expect(await board(t)).toHaveLength(1);
  });
  it("leaves out a lead already called in Zoho and takes it off the queue", async () => {
    const t = await setup(); await queueUp(t, 2);
    await mirror(t, [{ id: "L1", createdAt: "2026-11-24T04:00:00.000Z", calls: { first: "2026-11-24T04:20:00.000Z", last: "2026-11-24T04:20:00.000Z" } }, { id: "L2", createdAt: "2026-11-24T04:00:00.000Z" }]);
    const r = await handOutQueue(t.deps, { apply: true, by: "Manager" });
    expect(r).toMatchObject({ waiting: 2, alreadyCalled: 1, handedOut: 1, stillWaiting: 0 });
    const all = await loadAll(t.deps);
    expect(all.L1).toMatchObject({ rep: null, firstCallAt: "2026-11-24T04:20:00.000Z" });
    expect(all.L2!.rep).toBeTruthy();
  });
  it("hands out Tier A before Tier B, and the newest first inside a tier", async () => {
    const t = await setup();
    addLeads(t, 3);
    await setStatus(t, "leave", [...DIRECT, "madhu"]); // Tier B's row is Sadhana and Madhu
    await allocateLead(t.deps, "L1", { priority: "P2" }); // Tier B
    await allocateLead(t.deps, "L2", { priority: "P1" }); // Tier A
    await allocateLead(t.deps, "L3", { priority: "P1" }); // Tier A
    await setStatus(t, "active", [...DIRECT, "madhu"]);
    expect(await board(t)).toHaveLength(3);
    await mirror(t, [{ id: "L1", createdAt: "2026-11-24T04:00:00.000Z" }, { id: "L2", createdAt: "2026-11-24T01:00:00.000Z" }, { id: "L3", createdAt: "2026-11-24T03:00:00.000Z" }]);
    // One lead only (Sadhana's daily cap is shared by the tiers; everyone else in the rows is away): the newest Tier A lead gets it.
    const c = await loadConfig(t.deps);
    for (const r of c.reps) { if (r.key === "sadhana") r.dailyCap = 1; else if ([...DIRECT, "madhu"].includes(r.key)) r.status = "leave"; }
    await saveConfig(t.deps, c);
    const r = await handOutQueue(t.deps, { apply: true, by: "Manager" });
    expect(r.handedOut).toBe(1);
    const all = await loadAll(t.deps);
    expect(all.L3!.rep).toBe("sadhana");
    expect(all.L2!.rep).toBeNull(); expect(all.L1!.rep).toBeNull();
  });
  it("stops at the per-go maximum and says so; the rest stays queued for the next go", async () => {
    const t = await setup(); await queueUp(t, HAND_OUT_MAX + 5);
    const c = await loadConfig(t.deps); for (const r of c.reps) r.limits = { A: 0, B: 0, C: 0 }; await saveConfig(t.deps, c); // no open limits
    const p = await handOutQueue(t.deps, { apply: false, by: "M" });
    expect(p).toMatchObject({ waiting: HAND_OUT_MAX + 5, handedOut: HAND_OUT_MAX, stillWaiting: 5, capped: true, max: HAND_OUT_MAX });
    const r = await handOutQueue(t.deps, { apply: true, by: "M" });
    expect(r).toMatchObject({ handedOut: HAND_OUT_MAX, stillWaiting: 5, capped: true });
    expect(await board(t)).toHaveLength(5);
    expect((await handOutQueue(t.deps, { apply: true, by: "M" })).handedOut).toBe(5);
    expect(await board(t)).toHaveLength(0);
  }, 60_000);
  it("refuses while allocation is off, and never touches a closed or already-assigned lead", async () => {
    const t = await setup(); await queueUp(t, 2);
    const all = await loadAll(t.deps); all.L1!.closed = true; await t.deps.stores.kv.set("alloc:assignments", JSON.stringify(all));
    const r = await handOutQueue(t.deps, { apply: true, by: "M" });
    expect(r).toMatchObject({ waiting: 1, handedOut: 1 });
    const c = await loadConfig(t.deps); c.enabled = false; await saveConfig(t.deps, c);
    await expect(handOutQueue(t.deps, { apply: true, by: "M" })).rejects.toMatchObject({ message: "allocation_off", status: 409 });
  });
  it("writes no owner anywhere in Zoho", async () => {
    const t = await setup(); await queueUp(t, 2);
    let writes = 0; const orig = t.crm.updateLead.bind(t.crm); t.crm.updateLead = (async (...a: Parameters<typeof orig>) => { writes++; return orig(...a); }) as never;
    await handOutQueue(t.deps, { apply: true, by: "M" });
    expect(writes).toBe(0);
  });
});

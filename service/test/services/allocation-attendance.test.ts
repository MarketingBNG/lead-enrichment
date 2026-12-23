import { describe, expect, it } from "vitest";
import { awayReps, officeMinutes, parseDayEntries, phaseOf } from "../../src/core/attendance.js";
import { createZohoPeople, peopleBaseFor } from "../../src/adapters/zoho/people.js";
import { attendancePoll, attendanceView, loadSnapshot, loadTrial, loadWaiting } from "../../src/services/attendance.js";
import { allocateLead, allocationSweep, handOutQueue, loadAll, loadConfig, moveHeldLeads, overrideAssignment, releaseWaiting, resetRepDepartmentsCache, saveConfig, setAttendance, setDeptTimers, setTimersPaused, setZohoOwnerSync } from "../../src/services/allocation.js";
import { CALL_SUMMARY_VERSION, MIRROR_STATE_KEY } from "../../src/services/lead-mirror.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

const HOURS = { days: [1, 2, 3, 4, 5, 6], startHour: 10.5, endHour: 19 };
const MIN = 60_000;
/** India time on a November 2026 day (24 = Tuesday). */
const ist = (day: number, h: number, m = 0) => new Date(Date.UTC(2026, 10, day, h, m) - 330 * MIN).toISOString();
const META = "Calendly", LI = "Incorporation LinkdIn";

const setup = async (now: string, mode: "off" | "trial" | "on" = "on") => {
  resetRepDepartmentsCache();
  const t = makeTestDeps({ now });
  const cfg = { ...previousAllocConfig(), enabled: true };
  const { dailyCap: _, ...base } = cfg.reps[0]!;
  cfg.reps = ["ann", "bob", "cat", "amit", "rik", "san"].map((key) => ({ ...base, key, name: key, email: `${key}@example.com`, status: "active" as const, limits: { A: 0, B: 0, C: 0 } }));
  const m = { firstCallMin: 15, reassignMin: 60, fewestThisMonth: true };
  cfg.rows = [
    { ...m, id: "li", label: "LinkedIn", tiers: ["A", "B", "C"], types: ["linkedin"], reps: ["ann", "bob"], noReassign: true, keepCrmOwner: true },
    { ...m, id: "meta", label: "Meta", tiers: ["A", "B"], types: ["direct"], reps: ["ann", "bob", "cat"] },
    { ...m, id: "meta_c", label: "Meta C", tiers: ["C"], types: ["direct"], reps: ["cat"] },
  ];
  cfg.workHours = HOURS;
  cfg.standIns = { amit: { to: ["rik", "san"], from: "2026-01-01" } };
  await saveConfig(t.deps, cfg);
  for (const r of cfg.reps) t.crm.addUser({ id: `z_${r.key}`, name: r.name, email: r.email!, role: "salesperson" });
  // Ready leads: P2 unless said otherwise
  const pr: Record<string, { p: string; at: string }> = {};
  const rs = t.deps.stores.research as unknown as { forLeads: unknown; leadIdsByGate: unknown };
  rs.leadIdsByGate = async () => Object.keys(pr);
  rs.forLeads = async (ids: string[]) => Object.fromEntries(ids.filter((i) => pr[i]).map((id) => [id, [{ status: "done", gate: { outcome: "pass", priority: pr[id]!.p, reasons: [] }, requestedAt: pr[id]!.at, completedAt: pr[id]!.at }]]));
  // Check-ins
  const inNow = new Set<string>();
  const people = { broken: false, asked: 0 };
  t.deps.attendance = { day: async (email) => { people.asked++; if (people.broken) throw new Error("down"); return { in: inNow.has(email.split("@")[0]!) }; } };
  if (mode !== "off") await setAttendance(t.deps, mode, "Mgr");
  const add = (id: string, src = META, owner?: string, p = "P2") => { t.crm.addLead({ id, firstName: id, lastName: "X", company: `Co ${id}`, leadSource: src, ...(owner ? { ownerId: `z_${owner}` } : {}) }); pr[id] = { p, at: t.clock.now().toISOString() }; };
  /** One sweep at a time, with fresh check-ins. */
  const tick = async (who?: string[]) => { if (who) { inNow.clear(); who.forEach((w) => inNow.add(w)); } await attendancePoll(t.deps); await allocationSweep(t.deps); };
  const rep = async (id: string) => (await loadAll(t.deps))[id]?.rep;
  return { t, add, tick, rep, pr, people };
};
const ALL = ["ann", "bob", "cat", "amit", "rik", "san"];

describe("reading a day from Zoho People", () => {
  const pair = (a: string, b?: string) => ({ checkIn: a, ...(b !== undefined ? { checkOut: b } : {}) });
  it("the open entry decides", () => {
    expect(parseDayEntries({ entries: [pair("24-11-2026 09:00 AM", "24-11-2026 01:00 PM")] })).toEqual({ in: false }); // lunch or gone
    expect(parseDayEntries({ entries: [pair("24-11-2026 09:00 AM", "24-11-2026 01:00 PM"), pair("24-11-2026 01:45 PM", "-")] })).toEqual({ in: true });
    expect(parseDayEntries({ response: { result: [{ entries: [pair("09:00 AM")] }] } })).toEqual({ in: true });
    expect(parseDayEntries({ entries: [pair("09:00 AM"), { ...pair("01:00 PM"), breakId: "7", breakName: "Lunch" }] })).toEqual({ in: false });
    expect(parseDayEntries({ entries: [], firstIn: "-", status: "" })).toEqual({ in: false });
  });
  it("anything else is unknown, never away", () => {
    for (const x of [null, "", [], {}, { response: { errors: { message: "no permission" } } }, { error: "x" }, { entries: "none" }, { status: 1 }, { firstIn: "09:30", lastOut: "-" }, { firstIn: "09:30", entries: null }, { allowedToCheckIn: false }, { firstIn: "09:30", entries: [{ fromTime: "09:30", toTime: "-" }] }, { firstIn: "09:30", entries: [] }]) expect(parseDayEntries(x)).toBeNull();
  });
  it("asks for one person and day with GET only, and fails without printing values", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    let answer: unknown = { entries: [pair("09:00 AM")] };
    const f = (async (url: string, init?: RequestInit) => { calls.push({ url: String(url), ...(init?.method ? { method: init.method } : {}) }); return new Response(JSON.stringify(String(url).includes("/oauth/") ? { access_token: "tok", expires_in: 3600 } : answer)); }) as unknown as typeof fetch;
    const p = createZohoPeople({ baseUrl: "https://people.example", accountsUrl: "https://acc.example", clientId: "c", clientSecret: "s", refreshToken: "r", fetch: f, clock: { now: () => new Date(ist(24, 12)) } });
    expect(await p.day("ann@example.com", "2026-11-24")).toEqual({ in: true });
    expect(calls[1]!.url).toContain("date=24-11-2026"); expect(calls[1]!.url).toContain("emailId=ann%40example.com"); expect(calls[1]!.method).toBe("GET");
    answer = { secretName: "Ann Private" };
    await expect(p.day("ann@example.com", "2026-11-24")).rejects.toThrow(/unreadable \{secretName\}/);
  });
});

describe("region of the Zoho People host", () => {
  it("follows the accounts host", () => {
    expect(["https://accounts.zoho.in", "https://accounts.zoho.com", "https://accounts.zoho.com.au/", "x"].map(peopleBaseFor)).toEqual(["https://people.zoho.in", "https://people.zoho.com", "https://people.zoho.com.au", "https://people.zoho.com"]);
  });
});

describe("office day", () => {
  it("phases, a Sunday, and minutes away", () => {
    const at = (d: number, h: number, m = 0) => phaseOf(Date.parse(ist(d, h, m)), HOURS);
    expect([at(24, 9), at(24, 10, 30), at(24, 11), at(24, 19), at(24, 23), at(22, 12)]).toEqual(["before", "morning", "open", "after", "after", "before"]);
    expect(officeMinutes(Date.parse(ist(24, 18, 45)), Date.parse(ist(25, 10, 45)), HOURS)).toBe(30);
  });
  it("a recent call counts as at work; an old or missing answer is unknown", () => {
    const now = Date.parse(ist(24, 12)), reps = [{ key: "a", email: "A@x.com" }, { key: "b", email: "b@x.com" }, { key: "c" }];
    const snap = (at: number) => ({ people: { "a@x.com": { in: false, at: new Date(at).toISOString() } } });
    expect([...awayReps(reps, snap(now), now, {})]).toEqual(["a"]);
    expect(awayReps(reps, snap(now), now, { a: now - 10 * MIN }).size).toBe(0);
    expect(awayReps(reps, snap(now - 11 * MIN), now, {}).size).toBe(0);
    expect(awayReps(reps, null, now, {}).size).toBe(0);
  });
});

describe("giving out leads by check-in", () => {
  it("lunch: the next person gets it; everyone out: it waits, never the manager queue, and goes out when someone is back", async () => {
    const { t, add, tick, rep } = await setup(ist(24, 13));
    add("L1"); await tick(["bob", "cat"]); expect(await rep("L1")).toBe("bob");
    add("L2"); await tick([]);
    expect(await rep("L2")).toBeUndefined();
    expect((await loadWaiting(t.deps)).L2).toMatchObject({ rowId: "meta" });
    t.clock.advance(5 * MIN); await tick(["ann"]);
    expect(await rep("L2")).toBe("ann");
    expect(await loadWaiting(t.deps)).toEqual({});
    expect((await loadAll(t.deps)).L2!.log[0]).toMatchObject({ kind: "assigned", waited: expect.any(String) });
  });
  it("overnight: Meta leads wait for the office, LinkedIn and Amit's go to their person at once", async () => {
    const { t, add, tick, rep } = await setup(ist(23, 23, 30));
    add("M1"); add("LI1", LI, "bob"); add("A1", META, "amit");
    await tick([]);
    expect([await rep("M1"), await rep("LI1"), await rep("A1")]).toEqual([undefined, "bob", "rik"]);
    t.clock.set(ist(24, 9, 45)); await tick(["ann"]); // early bird: still waits
    expect(await rep("M1")).toBeUndefined();
    t.clock.set(ist(24, 10, 31)); await tick(["ann"]);
    expect(await rep("M1")).toBe("ann");
  });
  it("first person in with 20 waiting gets only their part; the rest goes to who is there after the sharing time", async () => {
    const { t, add, tick } = await setup(ist(23, 23));
    for (let i = 0; i < 20; i++) add(`M${i}`);
    await tick([]);
    const count = async () => { const n: Record<string, number> = {}; for (const a of Object.values(await loadAll(t.deps))) if (a.rep) n[a.rep] = (n[a.rep] ?? 0) + 1; return n; };
    t.clock.set(ist(24, 10, 31)); await tick(["ann"]);
    expect(await count()).toEqual({ ann: 7 });
    t.clock.set(ist(24, 10, 40)); await tick(["ann", "bob"]);
    expect(await count()).toEqual({ ann: 7, bob: 7 });
    t.clock.set(ist(24, 11, 1)); await tick(["ann", "bob"]); // cat never came
    const n = await count();
    expect(n.ann! + n.bob!).toBe(20); expect(n.cat).toBeUndefined();
  });
  it("a closure longer than two days never drops a waiting lead; managers hear once an office day", async () => {
    const { t, add, tick, rep } = await setup(ist(20, 20)); // Friday evening; Saturday is a holiday (nobody checks in), Sunday off
    add("M1"); await tick([]);
    for (let d = 21; d <= 23; d++) for (const h of [9, 12, 15, 18, 22]) { t.clock.set(ist(d, h)); await tick([]); }
    const told = t.notifier.notifications.filter((n) => n.message.includes("is waiting"));
    expect(told.length).toBe(2); // Saturday (an office day nobody came in on) and Monday
    t.clock.set(ist(24, 11, 5)); await tick(["cat"]);
    expect(await rep("M1")).toBe("cat");
  });
  it("after closing, only to someone still checked in", async () => {
    const { add, tick, rep } = await setup(ist(24, 19, 30));
    add("M1"); await tick([]); expect(await rep("M1")).toBeUndefined();
    await tick(["cat"]); expect(await rep("M1")).toBe("cat");
  });
  it("Zoho People down: as before attendance once the last answer is old, but the night still waits for the office", async () => {
    const { t, add, tick, rep, people } = await setup(ist(24, 13));
    await tick([]); people.broken = true;
    t.clock.advance(11 * MIN); add("M1"); await tick();
    expect(await rep("M1")).toBe("ann");
    t.clock.set(ist(24, 23)); add("M2"); await tick();
    expect(await rep("M2")).toBeUndefined();
    t.clock.set(ist(25, 10, 31)); await tick();
    expect(await rep("M2")).toBeTruthy();
  });
  it("called while it waited: it goes to whoever called", async () => {
    const { t, add, tick, rep } = await setup(ist(23, 23));
    add("M1"); await tick([]);
    await t.deps.stores.leadMirror!.upsertMany([{ id: "M1", lastName: "X", converted: false, createdAt: ist(23, 23), modifiedAt: ist(24, 9), zohoCalls: { count: 1, first: ist(24, 9), last: ist(24, 9), lastBy: "z_cat" } }] as never, ist(24, 9));
    await t.deps.stores.kv.set(MIRROR_STATE_KEY, JSON.stringify({ callSummaryVersion: CALL_SUMMARY_VERSION }));
    t.clock.set(ist(24, 10, 31)); await tick(["ann", "bob"]);
    expect(await rep("M1")).toBe("cat");
  });
  it("one stand-in at lunch: the other gets Amit's lead; the CRM owner is not written for it", async () => {
    const { t, add, tick, rep } = await setup(ist(24, 13));
    add("A1", META, "amit"); await tick(["san"]);
    expect(await rep("A1")).toBe("san");
    expect(t.crm.ownerWrites).toEqual([]);
  });
  it("the CRM is not read every minute for a waiting lead", async () => {
    const { t, add, tick } = await setup(ist(23, 23));
    add("M1"); await tick([]);
    const get = t.crm.getLead.bind(t.crm); let n = 0; t.crm.getLead = async (id: string) => { n++; return get(id); };
    for (let i = 0; i < 25; i++) { t.clock.advance(MIN); await tick(); }
    expect(n).toBe(0);
  });
  it("Give out now, a hand-out of a lead gone from Ready, and switching off", async () => {
    const { t, add, tick, rep, pr } = await setup(ist(23, 23));
    add("M1"); add("M2"); add("M3"); await tick([]);
    delete pr.M2; await tick();
    expect(Object.keys(await loadWaiting(t.deps)).sort()).toEqual(["M1", "M3"]);
    expect(await releaseWaiting(t.deps)).toEqual({ given: 2, stillWaiting: 0 });
    add("M4"); await tick(); expect(await rep("M4")).toBeUndefined();
    await setAttendance(t.deps, "off", "Mgr"); await allocationSweep(t.deps);
    expect(await rep("M4")).toBeTruthy();
    expect(await loadWaiting(t.deps)).toEqual({});
  });
});

describe("timers and people away", () => {
  const timed = async (at: string) => {
    const s = await setup(at);
    await s.t.deps.stores.kv.set("org:departments", JSON.stringify({ version: 1, departments: [{ id: "d1", name: "CFO 3", head: null, managers: [], members: ["ann", "bob", "cat"].map((k) => `${k}@example.com`) }] }));
    await setTimersPaused(s.t.deps, true, "Mgr"); await setDeptTimers(s.t.deps, "d1", true, "Mgr");
    s.t.clock.advance(1000);
    const run = async (min: number, who: string[]) => { for (let i = 0; i < min; i++) { s.t.clock.advance(MIN); await s.tick(who); } };
    return { ...s, run };
  };
  it("lunch pauses the timer, once, and the lead is still there afterwards", async () => {
    const { t, add, tick, rep, run } = await timed(ist(24, 12));
    add("M1"); await tick(ALL); await tick(ALL);
    const a0 = (await loadAll(t.deps)).M1!; expect(a0.rep).toBe("ann");
    await run(10, ALL);
    await run(45, ["bob", "cat"]); // ann at lunch
    expect(await rep("M1")).toBe("ann");
    await run(1, ALL);
    const a1 = (await loadAll(t.deps)).M1!;
    const moved = (Date.parse(a1.reassignAt) - Date.parse(a0.reassignAt)) / MIN;
    expect(moved).toBeGreaterThanOrEqual(44); expect(moved).toBeLessThanOrEqual(46);
    await run(5, ALL);
    expect((await loadAll(t.deps)).M1!.reassignAt).toBe(a1.reassignAt); // only once
    await run(60, ALL);
    expect(await rep("M1")).not.toBe("ann"); // the timer still ends
    expect((await loadAll(t.deps)).M1!.missedBy).toEqual(["ann"]);
  });
  it("not back: it moves to someone at work, without a miss against them", async () => {
    const { t, add, tick, rep, run } = await timed(ist(24, 14));
    add("M1"); await tick(ALL); await tick(ALL);
    await run(80, ["cat"]);
    expect(await rep("M1")).toBe("cat");
    const a = (await loadAll(t.deps)).M1!;
    expect(a.missedBy).toEqual([]);
    expect(a.log.at(-1)!.kind === "reassigned" || a.log.some((e) => e.kind === "reassigned" && e.reason === "ann not at work")).toBe(true);
  });
  it("the timer ends while everyone else is out: it stays, no misses pile up, managers hear once", async () => {
    const { t, add, tick, rep, run } = await timed(ist(24, 13));
    add("M1"); await tick(ALL); await tick(ALL);
    const sent = t.notifier.notifications.length;
    await run(90, ["ann"]);
    expect(await rep("M1")).toBe("ann");
    const a = (await loadAll(t.deps)).M1!;
    expect(a.missedBy).toEqual([]); expect(a.log.filter((e) => e.kind === "miss")).toEqual([]);
    expect(t.notifier.notifications.slice(sent).filter((n) => n.message.includes("was not called by ann in time") && n.userId === "managers").length).toBe(1);
    await run(1, ["ann", "bob"]); expect(await rep("M1")).toBe("bob");
  });
  it("a tier change during lunch leaves the lead with its holder", async () => {
    const { t, add, tick, rep, pr, run } = await timed(ist(24, 13));
    add("M1", META, undefined, "P1"); await tick(ALL); await tick(ALL);
    const who = (await rep("M1"))!;
    pr.M1!.p = "P2"; await run(2, ALL.filter((x) => x !== who));
    expect(await rep("M1")).toBe(who);
  });
  it("overnight is not time away: a holder back at 10:30 keeps the lead", async () => {
    const { t, add, tick, rep } = await timed(ist(24, 18, 40));
    add("M1"); await tick(ALL); await tick(ALL);
    const who = (await rep("M1"))!;
    for (const [d, h, m] of [[24, 19, 5], [24, 22, 50], [25, 8, 10], [25, 10, 29]] as const) { t.clock.set(ist(d, h, m)); await tick([]); }
    t.clock.set(ist(25, 10, 31)); await tick(ALL);
    expect(await rep("M1")).toBe(who);
  });
  it("a LinkedIn lead stays with someone who is away; their managers hear once", async () => {
    const { t, add, tick, rep, run } = await timed(ist(24, 12));
    add("LI1", LI, "ann"); await tick(["bob"]);
    expect(await rep("LI1")).toBe("ann");
    await run(100, ["bob"]);
    expect(await rep("LI1")).toBe("ann");
    expect(t.notifier.notifications.filter((n) => n.message.includes("It stays with them") && n.userId === "managers").length).toBe(1);
  });
});

describe("off, trial and settings", () => {
  it("off: nothing is read, nothing changes", async () => {
    const { t, add, rep, people } = await setup(ist(23, 23), "off");
    add("M1"); await attendancePoll(t.deps); await allocationSweep(t.deps);
    expect(await rep("M1")).toBe("ann"); expect(people.asked).toBe(0); expect(await loadSnapshot(t.deps)).toBeNull();
  });
  it("trial: allocation is exactly as without attendance, and the differences are written down", async () => {
    const run = async (mode: "off" | "trial") => {
      const s = await setup(ist(24, 13), mode);
      for (let i = 0; i < 4; i++) { s.add(`M${i}`); await s.tick(["cat"]); }
      const all = await loadAll(s.t.deps);
      return { all: JSON.stringify(all), trial: await loadTrial(s.t.deps), sent: s.t.notifier.notifications.length, waiting: await loadWaiting(s.t.deps) };
    };
    const off = await run("off"), trial = await run("trial");
    expect(trial.all).toBe(off.all); expect(trial.sent).toBe(off.sent); expect(trial.waiting).toEqual({});
    expect(trial.trial.map((x) => [x.actual, x.would])).toEqual([["ann", "cat"], ["bob", "cat"], ["cat", "cat"], ["ann", "cat"]]);
  });
  it("the saved rules never hold who is away; the view names people and waiting leads", async () => {
    const { t, add, tick } = await setup(ist(24, 13));
    add("M1"); await tick([]);
    expect(JSON.stringify(await loadConfig(t.deps))).not.toContain("\"away\"");
    const v = await attendanceView(t.deps);
    expect(v).toMatchObject({ connected: true, mode: "on" });
    expect(v.people.every((p) => p.state === "out")).toBe(true); expect(v.waiting.map((w) => w.leadId)).toEqual(["M1"]);
  });
  it("a manager's own move and the manager queue hand-out work whoever is checked in", async () => {
    const { t, add, tick, rep } = await setup(ist(24, 13));
    add("M1"); await tick(["ann"]);
    await overrideAssignment(t.deps, "M1", "bob", "Mgr", "covering");
    await tick(["ann"]); expect(await rep("M1")).toBe("bob");
    expect((await handOutQueue(t.deps, { apply: false, by: "" })).waiting).toBe(0);
    await setZohoOwnerSync(t.deps, false, "Mgr");
    void allocateLead;
  });
});

describe("found in review", () => {
  const caps = async (t: Awaited<ReturnType<typeof setup>>["t"], n: number, over: Partial<{ overflow: string[]; reps: string[] }> = {}) => {
    const c = await loadConfig(t.deps); for (const r of c.reps) if (["ann", "bob", "cat"].includes(r.key)) r.dailyCap = n;
    Object.assign(c.rows.find((r) => r.id === "meta")!, over); await saveConfig(t.deps, c);
  };
  const held = async (t: Awaited<ReturnType<typeof setup>>["t"]) => { const n: Record<string, number> = {}; for (const a of Object.values(await loadAll(t.deps))) { const k = a.rep ?? "queue"; n[k] = (n[k] ?? 0) + 1; } return n; };
  it("a waiting lead closed in the CRM leaves the waiting list and nobody is alerted", async () => {
    const { t, add, tick } = await setup(ist(23, 23));
    add("M1"); await tick([]);
    await t.crm.updateLead("M1", { status: "disqualified", legacyStatus: "Junk Lead" } as never).catch(() => undefined);
    const get = t.crm.getLead.bind(t.crm); t.crm.getLead = async (id: string) => { const l = await get(id); return l ? { ...l, converted: true } as never : l; };
    t.clock.set(ist(24, 11, 5)); await tick([]);
    expect(await loadWaiting(t.deps)).toEqual({});
    expect(t.notifier.notifications.filter((n) => n.message.includes("waiting"))).toEqual([]);
  });
  it("a tier change while waiting follows to the new row at once", async () => {
    const { t, add, tick, rep, pr } = await setup(ist(23, 23));
    add("M1"); await tick([]); pr.M1!.p = "P3";
    t.clock.set(ist(24, 10, 31)); await tick(["cat"]);
    expect(await rep("M1")).toBe("cat");
  });
  it("morning share: someone reaching their cap does not hand the absent people's part to others", async () => {
    const { t, add, tick } = await setup(ist(23, 23));
    await caps(t, 4, { overflow: ["san"] });
    for (let i = 0; i < 12; i++) add(`M${i}`);
    await tick([]);
    t.clock.set(ist(24, 10, 31)); await tick(["ann", "san"]); t.clock.advance(6 * MIN); await tick(["ann", "san"]);
    expect(await held(t)).toEqual({ ann: 4 });
  });
  it("a weekend of leads past today's caps waits for tomorrow instead of filling the manager queue", async () => {
    const { t, add, tick } = await setup(ist(21, 20));
    await setTimersPaused(t.deps, true, "Mgr"); // only the hand-out is under test
    await caps(t, 2);
    for (let i = 0; i < 9; i++) add(`M${i}`);
    await tick([]);
    t.clock.set(ist(23, 11, 5)); await tick(["ann", "bob", "cat"]);
    expect(await held(t)).toEqual({ ann: 2, bob: 2, cat: 2 });
    t.clock.set(ist(24, 11, 5)); await tick(["ann", "bob", "cat"]);
    expect(await held(t)).toEqual({ ann: 3, bob: 3, cat: 3 });
  });
  it("everyone in the row done for today and gone: the overflow person who is in gets it", async () => {
    const { t, add, tick, rep } = await setup(ist(24, 15));
    await caps(t, 1, { overflow: ["san"] });
    for (const id of ["M1", "M2", "M3"]) { add(id); await tick(["ann", "bob", "cat"]); }
    add("M4"); await tick(["san"]);
    expect(await rep("M4")).toBe("san");
  });
  const cfo3 = async (at: string) => {
    const s = await setup(at);
    await s.t.deps.stores.kv.set("org:departments", JSON.stringify({ version: 1, departments: [{ id: "d1", name: "CFO 3", head: null, managers: [], members: ALL.map((k) => `${k}@example.com`) }] }));
    await setTimersPaused(s.t.deps, true, "Mgr"); await setDeptTimers(s.t.deps, "d1", true, "Mgr");
    s.t.clock.advance(1000);
    const run = async (min: number, who: string[]) => { for (let i = 0; i < min; i++) { s.t.clock.advance(MIN); await s.tick(who); } };
    return { ...s, run };
  };
  it("a stand-in's lead on a timed row never moves because they are away", async () => {
    const { add, tick, rep, run } = await cfo3(ist(24, 13));
    add("A1", META, "amit"); await tick(ALL); await tick(ALL);
    expect(await rep("A1")).toBe("rik");
    await run(90, ["ann", "bob", "cat", "san"]);
    expect(await rep("A1")).toBe("rik");
  });
  it("no away move at night, not even to someone Zoho People does not know", async () => {
    const { t, add, tick, rep, run } = await cfo3(ist(24, 17));
    add("M1"); await tick(ALL); await tick(ALL);
    const day = t.deps.attendance!.day; t.deps.attendance = { day: async (e, d) => { if (e.startsWith("bob")) throw new Error("zoho_people_unreadable {}"); return day(e, d); } };
    const c = await loadConfig(t.deps); c.reps.find((r) => r.key === "bob")!.status = "leave"; await saveConfig(t.deps, c);
    await run(90, []);
    expect(await rep("M1")).toBe("ann");
    c.reps.find((r) => r.key === "bob")!.status = "active"; await saveConfig(t.deps, { ...(await loadConfig(t.deps)), reps: c.reps });
    for (const [d, h] of [[24, 20], [24, 22]] as const) { t.clock.set(ist(d, h)); await tick([]); }
    expect(await rep("M1")).toBe("ann");
  });
  it("a holder at work is never reported as not checked in", async () => {
    const { t, add, tick, run } = await cfo3(ist(24, 13));
    add("M1"); await tick(ALL); await tick(ALL);
    await run(70, ["ann"]);
    expect(t.notifier.notifications.filter((n) => n.message.includes("not checked in"))).toEqual([]);
  });
  it("one unreadable group does not stop the others; a service that is down is not asked for everyone", async () => {
    const { t } = await setup(ist(24, 13));
    let asked = 0;
    t.deps.attendance = { day: async (e) => { asked++; if (!/^(rik|san)/.test(e)) throw new Error("zoho_people_unreadable {}"); return { in: true }; } };
    expect(await attendancePoll(t.deps)).toEqual({ read: 2, failed: 4 }); expect(asked).toBe(6);
    asked = 0; t.deps.attendance = { day: async () => { asked++; throw new Error("zoho_people_http_503"); } };
    expect((await attendancePoll(t.deps))!.read).toBe(0); expect(asked).toBe(4);
  });
  it("a new trial starts empty", async () => {
    const { t, add, tick } = await setup(ist(24, 13), "trial");
    add("M1"); await tick(["cat"]); expect((await loadTrial(t.deps)).length).toBe(1);
    await setAttendance(t.deps, "off", "Mgr"); t.clock.advance(MIN); await setAttendance(t.deps, "trial", "Mgr");
    expect(await loadTrial(t.deps)).toEqual([]);
  });
  it("a bulk move does not carry the old holder's absence over", async () => {
    const { t, add, tick, rep, run } = await cfo3(ist(24, 13));
    add("M1"); await tick(ALL); await tick(ALL);
    await run(70, ["bob", "cat"]);
    await moveHeldLeads(t.deps, [{ from: "ann", to: ["bob"] }], { apply: true, by: "Mgr" });
    await run(8, ["cat"]);
    expect(await rep("M1")).toBe("bob");
  });
  it("the longest-waiting lead goes first, however many newer ones come", async () => {
    const { t, add, tick, rep, pr } = await setup(ist(21, 20));
    await setTimersPaused(t.deps, true, "Mgr"); await caps(t, 1);
    const rs = t.deps.stores.research as unknown as { leadIdsByGate: unknown }; rs.leadIdsByGate = async () => Object.keys(pr).reverse(); // newest first, as live
    add("OLD"); await tick([]); t.clock.advance(MIN); for (let i = 0; i < 5; i++) add(`N${i}`); await tick([]);
    t.clock.set(ist(23, 11, 5)); await tick(["ann", "bob", "cat"]);
    expect(await rep("OLD")).toBeTruthy();
  });
  it("Give out now past the caps: they keep waiting and are not counted as given; the alert says why", async () => {
    const { t, add, tick } = await setup(ist(21, 20));
    await setTimersPaused(t.deps, true, "Mgr"); await caps(t, 1);
    for (let i = 0; i < 5; i++) add(`M${i}`);
    await tick([]); t.clock.set(ist(23, 11, 5)); await tick(["ann", "bob", "cat"]);
    expect(await releaseWaiting(t.deps)).toEqual({ given: 0, stillWaiting: 2 });
    expect(await held(t)).toEqual({ ann: 1, bob: 1, cat: 1 });
    const n = t.notifier.notifications.filter((x) => x.message.includes("is waiting"));
    expect(n.length).toBe(2); expect(n.every((x) => x.message.includes("has today's number of leads"))).toBe(true);
  });
  it("a waiting lead deleted in the CRM is dropped; one that could not be read is kept", async () => {
    const { t, add, tick } = await setup(ist(23, 23));
    add("M1"); await tick([]);
    t.crm.getLead = async () => { throw new Error("429"); };
    t.clock.set(ist(24, 11, 5)); await tick(["ann"]); expect(Object.keys(await loadWaiting(t.deps))).toEqual(["M1"]);
    t.crm.getLead = async () => null;
    t.clock.advance(6 * MIN); await tick(["ann"]); expect(await loadWaiting(t.deps)).toEqual({});
  });
  it("left at 18:00 and not in the next morning: the time away goes on where it was", async () => {
    const { t, add, tick, rep } = await cfo3(ist(24, 17, 50));
    add("M1"); await tick(ALL); await tick(ALL);
    const rest = ["bob", "cat"];
    for (const [h, m] of [[18, 0], [18, 30], [18, 59], [19, 30], [22, 58]] as const) { t.clock.set(ist(24, h, m)); await tick(rest); }
    for (const [d, h, m] of [[24, 23, 30], [25, 4, 0], [25, 7, 59]] as const) { t.clock.set(ist(d, h, m)); await allocationSweep(t.deps); } // no reads at night
    t.clock.set(ist(25, 10, 31)); await tick(rest); expect(await rep("M1")).toBe("ann");
    t.clock.set(ist(25, 10, 48)); await tick(rest); expect(await rep("M1")).not.toBe("ann");
  });
  it("morning share: a name listed twice gets a double part", async () => {
    const { t, add, tick } = await setup(ist(23, 23));
    await setTimersPaused(t.deps, true, "Mgr"); await caps(t, 0, { reps: ["ann", "ann", "bob"] });
    for (let i = 0; i < 12; i++) add(`M${i}`);
    await tick([]); t.clock.set(ist(24, 10, 31)); await tick(["ann", "bob"]);
    expect(await held(t)).toEqual({ ann: 8, bob: 4 });
  });
});

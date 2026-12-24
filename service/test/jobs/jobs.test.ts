import { describe, expect, it } from "vitest";
import { makeTestDeps } from "../helpers/deps.js";
import { MemoryBus } from "../../src/bus/memory-bus.js";
import type { Deps } from "../../src/deps.js";
import type { EventEnvelope } from "../../src/schemas/events.js";
import type { EnrichedLeadInput } from "../../src/schemas/canonical.js";
import { apolloPoll, firefliesPoll, followupScan, reconciliation, staleScan, APOLLO_CURSOR_KEY, RECONCILIATION_KEY } from "../../src/jobs/index.js";
import { DUE_CHECK_EVERY_MS, DUE_CHECK_FROM_MS, JOBS, lastRunKey, runIsDue, startScheduler, type JobName } from "../../src/jobs/scheduler.js";

/** Deps whose bus only records published envelopes. */
function capture() {
  const t = makeTestDeps();
  const published: EventEnvelope[] = [];
  const deps: Deps = { ...t.deps, bus: { publish: async (e) => { published.push(e); } } };
  return { t, deps, published };
}

const inp = (id: string): EnrichedLeadInput => ({
  source: "apollo", sourceRecordId: id, enrichedAt: "2026-03-01T00:00:00.000Z",
  person: { lastName: "L" + id }, company: { name: "C", countries: [] }, signals: {},
});

describe("jobs", () => {
  it("apolloPoll publishes lead.enriched with apollo keys and stores the cursor", async () => {
    const { t, deps, published } = capture();
    t.apollo.addPage([{ raw: {}, input: inp("p1") }]).addPage([{ raw: {}, input: inp("p2") }]);
    const r = await apolloPoll(deps);
    expect(r.published).toBe(2);
    expect(published.map((e) => [e.event_type, e.idempotency_key, e.source])).toEqual([
      ["lead.enriched", "apollo:p1:2026-03-01T00:00:00.000Z", "apollo"],
      ["lead.enriched", "apollo:p2:2026-03-01T00:00:00.000Z", "apollo"],
    ]);
    expect(published[0]!.data.input).toEqual(inp("p1"));
    expect(await t.deps.stores.kv.get(APOLLO_CURSOR_KEY)).toBe("");
  });

  it("firefliesPoll publishes call.completed with fireflies keys and advances since", async () => {
    const { t, deps, published } = capture();
    t.fireflies.addMeeting({ providerRef: "ff1", title: "Disc", meetingTime: "2026-03-02T04:00:00.000Z", attendeeEmails: [], summary: "", actionItems: [], sentences: [] });
    await firefliesPoll(deps);
    expect(published.map((e) => [e.event_type, e.idempotency_key, e.object_id])).toEqual([["call.completed", "fireflies:ff1", "ff1"]]);
    expect(await t.deps.stores.kv.get("fireflies:since")).toBe("2026-03-02T05:30:00.000Z");
  });

  it("followupScan publishes followup.due for due tasks only, with step for sequence tasks", async () => {
    const { t, deps, published } = capture();
    const lead = t.crm.addLead({ lastName: "A", company: "Co", status: "assigned", salesOsManaged: true, ownerId: "rep_1" });
    const ref = { type: "lead" as const, id: lead.id };
    const due = await t.crm.createTask({ subject: "First touch", type: "first_touch", dueAt: "2026-03-01T00:00:00.000Z", ownerId: "rep_1", linked: ref, source: "system" });
    await t.crm.createTask({ subject: "Later", type: "custom", dueAt: "2026-03-09T00:00:00.000Z", ownerId: "rep_1", linked: ref, source: "system" });
    await followupScan(deps);
    expect(published).toHaveLength(1);
    expect(published[0]!.idempotency_key).toBe(`fu:${due.id}:2026-03-01T00:00:00.000Z`);
    expect(published[0]!.data).toMatchObject({ taskId: due.id, ref, step: 0 });
  });

  it("staleScan publishes record.stale with a per-day key", async () => {
    const { t, deps, published } = capture();
    const lead = t.crm.addLead({ lastName: "A", company: "Co", status: "contacted", salesOsManaged: true, ownerId: "rep_1", lastContactedAt: "2026-02-01T00:00:00.000Z", modifiedAt: "2026-02-01T00:00:00.000Z" });
    await staleScan(deps);
    expect(published).toHaveLength(1);
    expect(published[0]!.idempotency_key).toBe(`stale:lead:${lead.id}:2026-03-02`);
    expect(published[0]!.data).toMatchObject({ ref: { type: "lead", id: lead.id }, level: "manager" });
  });

  it("staleScan: a recent Zoho call or dialer-free contact keeps a lead fresh; Zoho Last_Activity_Time and scheduled calls do not", async () => {
    const { t, deps, published } = capture();
    const old = "2026-02-01T00:00:00.000Z";
    const mk = (over: object) => t.crm.addLead({ lastName: "A", company: "Co", status: "contacted", salesOsManaged: true, ownerId: "rep_1", lastContactedAt: old, modifiedAt: old, ...over });
    const called = mk({});
    const taskBump = mk({ lastActivityAt: "2026-03-01T00:00:00.000Z" }); // Zoho bumps this for Sales OS's own tasks
    const future = mk({});
    await t.crm.logActivity({ type: "call", linked: { type: "lead", id: called.id }, timestamp: "2026-03-01T00:00:00.000Z" } as never);
    await t.crm.logActivity({ type: "call", linked: { type: "lead", id: future.id }, timestamp: "2026-03-20T00:00:00.000Z" } as never);
    await staleScan(deps);
    const ids = published.map((e) => (e.data as { ref: { id: string } }).ref.id).sort();
    expect(ids).toEqual([taskBump.id, future.id].sort());
  });

  it("reconciliation reports gaps, repairs missing next actions and stores the report", async () => {
    const { t, deps } = capture();
    const a = t.crm.addLead({ lastName: "A", company: "Co", email: "dup@co.io", status: "assigned", salesOsManaged: true, ownerId: "rep_1" });
    t.crm.addLead({ lastName: "B", company: "Co", email: "DUP@co.io", status: "qualified", salesOsManaged: true });
    const r = await reconciliation(deps);
    expect(r.activeLeads).toBe(2);
    expect(r.missingOwner).toHaveLength(1);
    expect(r.duplicateEmails).toEqual([{ email: "dup@co.io", leadIds: expect.arrayContaining([a.id]) }]);
    expect(r.missingNextAction.map((m) => m.result)).toEqual(["created", "created"]);
    expect(t.crm.leads.get(a.id)!.nextActionAt).toBeTruthy();
    expect(JSON.parse((await t.deps.stores.kv.get(RECONCILIATION_KEY))!).activeLeads).toBe(2);
    const again = await reconciliation(deps);
    expect(again.missingNextAction).toHaveLength(0);
  });

  it("scheduler runs jobs on its timers, logs failures and stops", async () => {
    const t = makeTestDeps();
    const timers: { fn: () => void; ms: number }[] = [];
    let cleared = 0;
    t.apollo.failNext(new Error("apollo down"));
    const s = startScheduler(t.deps, t.bus as MemoryBus, {
      intervals: { apolloPoll: 1000, crmPush: 0, apiUsage: 0, firefliesPoll: 0, followupScan: 0, staleScan: 0, reconciliation: 0, sendSweep: 0, researchAudit: 0, allocationSweep: 0, leadMirrorSync: 0, creditRetry: 0, apiLogPurge: 0, spendGuard: 0, managerDigest: 0 },
      setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearInterval: () => { cleared++; },
    });
    expect(timers.map((x) => x.ms)).toEqual([1000]);
    await s.runNow("apolloPoll");
    expect(t.log.lines.some((l) => l.level === "error" && /job failed/.test(l.msg ?? ""))).toBe(true);
    s.stop();
    expect(cleared).toBe(1);
  });

  it("a daily job runs when it is due, even when the app restarts more often than once a day", async () => {
    const t = makeTestDeps();
    const H = 60 * 60_000;
    const runsOf = () => t.log.lines.filter((l) => /^scheduler: job (done|failed)$/.test(l.msg ?? "") && (l.obj as { job?: string }).job === "reconciliation").length;
    const off = Object.fromEntries(Object.keys(JOBS).map((k) => [k, 0])) as Record<JobName, number>;
    const start = () => {
      const timers: number[] = [];
      const s = startScheduler(t.deps, t.bus as MemoryBus, { intervals: { ...off, reconciliation: 24 * H }, setInterval: (_fn, ms) => { timers.push(ms); return timers.length; } });
      return { s, timers };
    };
    const first = start();
    // Checked every 5 minutes instead of a 24-hour timer; never run before, so it runs at the first check.
    expect(first.timers).toEqual([DUE_CHECK_EVERY_MS]);
    expect(await first.s.checkDue("reconciliation")).toBe(true);
    expect(JSON.parse((await t.deps.stores.kv.get(lastRunKey("reconciliation")))!)).toMatchObject({ startedAt: t.clock.now().getTime(), finishedAt: t.clock.now().getTime() });
    expect(await first.s.checkDue("reconciliation")).toBe(false);
    // A restart 23 hours later (a push): not due yet.
    t.clock.advance(23 * H);
    expect(await start().s.checkDue("reconciliation")).toBe(false);
    // The same process 24 hours after the last start, checked a few ms early: still runs (no drift to the next check).
    t.clock.advance(H - 50);
    expect(await first.s.checkDue("reconciliation")).toBe(true);
    // A restart one day later: due again (a bare 24-hour timer would have waited another day after the restart).
    t.clock.advance(24 * H);
    expect(await start().s.checkDue("reconciliation")).toBe(true);
    expect(runsOf()).toBe(3);
  });

  it("a run that never finished (killed by a deploy, or failed) is tried again within the hour, not a day later", async () => {
    const t = makeTestDeps();
    const H = 60 * 60_000;
    const now = () => t.clock.now().getTime();
    const off = Object.fromEntries(Object.keys(JOBS).map((k) => [k, 0])) as Record<JobName, number>;
    const s = startScheduler(t.deps, t.bus as MemoryBus, { intervals: { ...off, reconciliation: 24 * H }, setInterval: () => 1 });
    // Started 30 minutes ago and never finished (the process was killed mid-run, or the other instance is still on it).
    await t.deps.stores.kv.set(lastRunKey("reconciliation"), JSON.stringify({ startedAt: now() - 30 * 60_000 }));
    expect(await s.checkDue("reconciliation")).toBe(false);
    t.clock.advance(30 * 60_000);
    expect(await s.checkDue("reconciliation")).toBe(true);
    // A stamp from the future (clock or hand edit gone wrong) never blocks the job.
    await t.deps.stores.kv.set(lastRunKey("reconciliation"), JSON.stringify({ startedAt: now() + 10 * H, finishedAt: now() + 10 * H }));
    expect(await s.checkDue("reconciliation")).toBe(true);
    // Garbage in kv: a new process (nothing in memory) takes it as never run; this one still remembers its own run.
    await t.deps.stores.kv.set(lastRunKey("reconciliation"), "not json");
    expect(await s.checkDue("reconciliation")).toBe(false);
    const fresh = startScheduler(t.deps, t.bus as MemoryBus, { intervals: { ...off, reconciliation: 24 * H }, setInterval: () => 1 });
    await t.deps.stores.kv.set(lastRunKey("reconciliation"), "not json");
    expect(await fresh.checkDue("reconciliation")).toBe(true);
  });

  it("a failed run stays unfinished, so it is retried within the hour", () => {
    const H = 60 * 60_000, t0 = Date.parse("2026-03-02T00:00:00Z");
    expect(runIsDue({ startedAt: t0 }, t0 + 59 * 60_000, 24 * H)).toBe(false);
    expect(runIsDue({ startedAt: t0 }, t0 + H, 24 * H)).toBe(true);
    expect(runIsDue({ startedAt: t0, finishedAt: t0 + 1000 }, t0 + H, 24 * H)).toBe(false);
    expect(runIsDue({ startedAt: t0, finishedAt: t0 + 1000 }, t0 + H - 60_000, H)).toBe(true); // hourly job, checked a minute early
    expect(runIsDue({ startedAt: t0, finishedAt: t0 + 1000 }, t0 + H - 5 * 60_000, H)).toBe(false);
    expect(runIsDue(null, t0, H)).toBe(true);
  });

  it("only jobs of an hour or more are due-checked; fast jobs keep their plain timer", () => {
    const t = makeTestDeps();
    const timers: number[] = [];
    const off = Object.fromEntries(Object.keys(JOBS).map((k) => [k, 0])) as Record<JobName, number>;
    startScheduler(t.deps, t.bus as MemoryBus, { intervals: { ...off, allocationSweep: 60_000, sendSweep: DUE_CHECK_FROM_MS - 60_000, spendGuard: DUE_CHECK_FROM_MS }, setInterval: (_fn, ms) => { timers.push(ms); return 1; } });
    expect(timers.sort((x, y) => x - y)).toEqual([60_000, DUE_CHECK_EVERY_MS, DUE_CHECK_FROM_MS - 60_000]);
  });
});

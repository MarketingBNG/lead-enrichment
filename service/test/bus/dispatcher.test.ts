import { describe, expect, it } from "vitest";
import { makeTestDeps } from "../helpers/deps.js";
import { makeEvent } from "../../src/util/envelope.js";
import { OutcomeUnknownError } from "../../src/ports/index.js";
import type { Handler } from "../../src/deps.js";
import { backoffDelay } from "../../src/bus/dispatcher.js";

function ev(t: ReturnType<typeof makeTestDeps>, key = "k1") {
  return makeEvent(t.deps, { type: "lead.enriched", source: "system", object: { type: "lead", id: "L1" }, key });
}

describe("dispatcher", () => {
  it("processes once and skips duplicates by idempotency key", async () => {
    let calls = 0;
    const t = makeTestDeps({ registry: { "lead.enriched": async () => { calls++; } } });
    await t.bus.publish(ev(t));
    await t.bus.publish(ev(t)); // new event_id, same key
    const out = await t.drain();
    expect(out.map((o) => o.status)).toEqual(["done", "skipped_duplicate"]);
    expect(calls).toBe(1);
    expect((await t.deps.stores.events.get(out[0]!.eventId))?.status).toBe("done");
    expect((await t.deps.stores.events.get(out[1]!.eventId))?.status).toBe("skipped_duplicate");
  });

  it("retries with backoff then succeeds", async () => {
    let calls = 0;
    const delays: number[] = [];
    const h: Handler = async () => { if (++calls < 3) throw new Error("boom"); };
    const t = makeTestDeps({ registry: { "lead.enriched": h }, dispatcher: { baseDelayMs: 100, sleep: async (ms) => { delays.push(ms); } } });
    const r = await t.dispatcher.process(ev(t));
    expect(r).toMatchObject({ status: "done", attempts: 3 });
    expect(delays).toEqual([100, 200]);
    expect(await t.deps.stores.deadLetters.count()).toBe(0);
  });

  it("with a bus that can retry later, schedules the retry instead of holding the worker, then resumes", async () => {
    let calls = 0;
    const slept: number[] = [];
    const h: Handler = async () => { if (++calls < 2) throw new Error("not ready"); };
    const t = makeTestDeps({ registry: { "lead.enriched": h }, dispatcher: { baseDelayMs: 100, sleep: async (ms) => { slept.push(ms); } } });
    const scheduled: Array<{ attempts: number; delayMs: number }> = [];
    const retrying = Object.assign(Object.create(t.bus), { scheduleRetry: async (_e: unknown, attempts: number, delayMs: number) => { scheduled.push({ attempts, delayMs }); } });
    t.dispatcher.setBus(retrying);
    const e = ev(t);
    const first = await t.dispatcher.process(e);
    expect(first).toMatchObject({ status: "retry_scheduled", attempts: 1, delayMs: 100 });
    expect(slept).toEqual([]);
    expect(scheduled).toEqual([{ attempts: 1, delayMs: 100 }]);
    const second = await t.dispatcher.resume(e, 1);
    expect(second).toMatchObject({ status: "done", attempts: 2 });
    expect((await t.deps.stores.events.get(e.event_id))?.status).toBe("done");
    expect(await t.dispatcher.resume(e, 2)).toMatchObject({ status: "skipped_duplicate" });
  });

  it("dead-letters after maxAttempts and notifies ops", async () => {
    let calls = 0;
    const t = makeTestDeps({ registry: { "lead.enriched": async () => { calls++; throw new Error("down"); } }, dispatcher: { maxAttempts: 3 } });
    const r = await t.dispatcher.process(ev(t));
    expect(r.status).toBe("dead_lettered");
    expect(calls).toBe(3);
    expect((await t.deps.stores.events.get(r.eventId))?.status).toBe("dead_lettered");
    expect(await t.deps.stores.deadLetters.count()).toBe(1);
    expect(t.notifier.forUser("ops_1")).toHaveLength(1);
    expect(t.notifier.forUser("rep_1")).toHaveLength(0);
  });

  it("never retries OutcomeUnknownError", async () => {
    let calls = 0;
    const t = makeTestDeps({ registry: { "lead.enriched": async () => { calls++; throw new OutcomeUnknownError("timeout after send"); } } });
    const r = await t.dispatcher.process(ev(t));
    expect(calls).toBe(1);
    expect(r.status === "dead_lettered" && r.reason).toMatch(/^outcome_unknown/);
  });

  it("dead-letters invalid envelopes", async () => {
    const t = makeTestDeps({ registry: {} });
    const r = await t.dispatcher.process({ event_type: "nope" });
    expect(r.status).toBe("dead_lettered");
    expect((await t.deps.stores.deadLetters.list())[0]!.reason).toMatch(/^invalid_envelope/);
  });

  it("replay re-processes a dead letter once", async () => {
    let fail = true;
    let calls = 0;
    const t = makeTestDeps({ registry: { "lead.enriched": async () => { calls++; if (fail) throw new Error("x"); } }, dispatcher: { maxAttempts: 1 } });
    const r = await t.dispatcher.process(ev(t));
    if (r.status !== "dead_lettered") throw new Error("expected dead letter");
    fail = false;
    const again = await t.dispatcher.replay(r.deadLetterId);
    expect(again.status).toBe("done");
    expect((await t.deps.stores.deadLetters.get(r.deadLetterId))?.replayedAt).toBeTruthy();
    await expect(t.dispatcher.replay(r.deadLetterId)).rejects.toThrow(/already replayed/);
    expect(calls).toBe(2);
  });

  it("replay gets a full retry budget", async () => {
    let calls = 0;
    let failUntil = 2;
    const t = makeTestDeps({ registry: { "lead.enriched": async () => { calls++; if (calls <= failUntil) throw new Error("x"); } }, dispatcher: { maxAttempts: 2 } });
    const r = await t.dispatcher.process(ev(t));
    if (r.status !== "dead_lettered") throw new Error("expected dead letter");
    failUntil = 3; // replay: fail once, then succeed
    expect((await t.dispatcher.replay(r.deadLetterId)).status).toBe("done");
    expect(calls).toBe(4);
  });

  it("one drain processes events published by handlers", async () => {
    const t = makeTestDeps({
      registry: {
        "lead.enriched": async (d) => { await d.bus.publish(makeEvent(d, { type: "lead.assigned", source: "system", object: { type: "lead", id: "L1" }, key: "assign-L1" })); },
        "lead.assigned": async () => {},
      },
    });
    await t.bus.publish(ev(t));
    const out = await t.drain();
    expect(out.map((o) => o.status)).toEqual(["done", "done"]);
  });

  it("trips the loop guard", async () => {
    const t = makeTestDeps({
      registry: { "lead.enriched": async (d, e) => { await d.bus.publish(makeEvent(d, { type: "lead.enriched", source: "system", object: { type: "lead", id: "L1" }, key: e.idempotency_key + "+" })); } },
    });
    await t.bus.publish(ev(t));
    const small = new (await import("../../src/bus/memory-bus.js")).MemoryBus(t.dispatcher, { maxEvents: 5 });
    t.dispatcher.setBus(small);
    await small.publish(ev(t, "loop"));
    await expect(small.drain()).rejects.toThrow(/loop guard/);
  });

  it("backoff is bounded", () => {
    expect(backoffDelay(1, 30_000, 3_600_000)).toBe(30_000);
    expect(backoffDelay(20, 30_000, 3_600_000)).toBe(3_600_000);
  });
});

import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { effectiveOwnerId } from "../../src/handlers/call-completed.js";
import { eventsByStatus } from "../../src/http/routes/ops.js";
import { pruneEvents } from "../../src/jobs/index.js";

describe("bug 5: reviews go to the allocated rep", () => {
  it("open allocation -> rep's Zoho id (else email); no/closed allocation -> Zoho owner", async () => {
    const t = setupEnrichment({});
    const asg = (rep: string | null, closed?: boolean) => ({ leadId: "L1", tier: "A", leadType: "form", rowId: null, rep, assignedAt: "x", slaDueAt: "x", reassignAt: "x", missedBy: [], warned: {}, overrides: 0, calls: [], log: [], ...(closed ? { closed } : {}) });
    expect(await effectiveOwnerId(t.deps, "L1", "zohoOwner")).toBe("zohoOwner");
    await t.deps.stores.kv.set("alloc:config", JSON.stringify({ reps: [{ key: "ravi", name: "Ravi", zohoUserId: "z_ravi" }, { key: "madhu", name: "Madhu", email: "Madhu@X.com" }] }));
    await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({ L1: asg("ravi") }));
    expect(await effectiveOwnerId(t.deps, "L1", "zohoOwner")).toBe("z_ravi");
    await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({ L1: asg("madhu") }));
    expect(await effectiveOwnerId(t.deps, "L1", "zohoOwner")).toBe("madhu@x.com");
    await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({ L1: asg("ravi", true) }));
    expect(await effectiveOwnerId(t.deps, "L1", "zohoOwner")).toBe("zohoOwner");
  });
});

describe("bug 21: event counts and pruning", () => {
  it("eventsByStatus uses countByStatus when present and never lists", async () => {
    const stores = { events: { countByStatus: async () => ({ done: 150_000, failed: 2 }), list: async () => { throw new Error("must not list"); } } } as never;
    const r = await eventsByStatus({ stores });
    expect(r.done).toBe(150_000);
    expect(r.failed).toBe(2);
    expect(r.dead_lettered).toBe(0);
  });
  it("pruneEvents is a no-op without pruneFinished and loops until empty with it", async () => {
    const t = setupEnrichment({});
    expect(await pruneEvents(t.deps)).toEqual({ events: 0, keys: 0 });
    let calls = 0; let cutoff = 0;
    const deps = { ...t.deps, stores: { ...t.deps.stores, events: { ...t.deps.stores.events, pruneFinished: async (b: Date) => { cutoff = b.getTime(); return ++calls < 3 ? { events: 5, keys: 5 } : { events: 0, keys: 0 }; } } } };
    expect(await pruneEvents(deps as never)).toEqual({ events: 10, keys: 10 });
    expect(cutoff).toBeLessThan(t.deps.clock.now().getTime() - 59 * 86_400_000);
  });
});

describe("bug 20: healthz and ops alerts", () => {
  it("/healthz is 503 when the store fails, 200 otherwise", async () => {
    const t = setupEnrichment({});
    const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
    expect((await app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
    t.deps.stores.kv.get = async () => { throw new Error("db down"); };
    expect((await app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(503);
  });
});

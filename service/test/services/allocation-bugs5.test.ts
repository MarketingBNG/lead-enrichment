import { describe, expect, it } from "vitest";
import { allocationSweep, allocateLead, loadAll, loadConfig, saveConfig } from "../../src/services/allocation.js";
import { CALL_SUMMARY_VERSION, MIRROR_STATE_KEY } from "../../src/services/lead-mirror.js";
import { makeTestDeps } from "../helpers/deps.js";

const setup = async () => {
  const t = makeTestDeps({ now: "2026-11-24T05:00:00.000Z" });
  t.crm.addLead({ id: "L1", firstName: "Asha", lastName: "Rao", company: "Acme", leadSource: "Calendly", phone: "+919800000000", email: "a@acme.com" });
  const c = await loadConfig(t.deps); c.enabled = true; await saveConfig(t.deps, c);
  return t;
};

describe("sweep does not rewrite assignments when nothing changed (#7)", () => {
  it("skips the kv write on an idle sweep", async () => {
    const t = await setup();
    await allocateLead(t.deps, "L1", { priority: "P1" });
    const kv = t.deps.stores.kv; const set = kv.set.bind(kv); let writes = 0;
    kv.set = (async (k: string, v: string) => { if (k === "alloc:assignments") writes++; return set(k, v); }) as typeof kv.set;
    t.clock.advance(1000);
    await allocationSweep(t.deps);
    expect(writes).toBe(0);
    expect((await loadAll(t.deps)).L1!.closed).toBeFalsy();
  });
});

describe("close check sees local patches on mirror rows (#2)", () => {
  it("a mirror row with rawStatus Open and a local Junk patch closes the assignment", async () => {
    const t = await setup();
    await allocateLead(t.deps, "L1", { priority: "P1" });
    const row = { id: "L1", firstName: "Asha", lastName: "Rao", rawStatus: "Not Contacted", converted: false } as never;
    const patch = new Map([["L1", { id: "L1", patch: { legacyStatus: "Junk Lead" } }]]) as never;
    const d = t.deps as unknown as { crm: Record<string, unknown>; stores: { leadMirror: Record<string, unknown>; kv: { set: (k: string, v: string) => Promise<void> } } };
    d.stores.leadMirror = { ...d.stores.leadMirror, query: async () => ({ items: [row], nextCursor: null }) };
    await d.stores.kv.set(MIRROR_STATE_KEY, JSON.stringify({ fullLoadCompletedAt: "2026-11-24T04:59:00.000Z", lastSyncAt: "2026-11-24T04:59:00.000Z", callSummaryVersion: CALL_SUMMARY_VERSION }));
    d.crm.leadPatchSnapshot = async () => patch;
    d.crm.applyLeadPatches = async (items: Array<Record<string, unknown>>) => items.map((l) => ({ ...l, legacyStatus: "Junk Lead" }));
    t.clock.advance(60_000);
    await allocationSweep(t.deps);
    expect((await loadAll(t.deps)).L1).toMatchObject({ closed: true, closedReason: "crm" });
  });
});

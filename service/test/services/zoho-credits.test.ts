import { expect, it } from "vitest";
import { createZohoCrm } from "../../src/adapters/zoho/crm.js";
import type { ZohoRequest } from "../../src/adapters/zoho/http.js";
import { newLeadsSync, NEW_LEADS_CURSOR_KEY } from "../../src/jobs/enrichment.js";
import { JOBS } from "../../src/jobs/scheduler.js";
import { allocationSweep, loadConfig, saveConfig } from "../../src/services/allocation.js";
import { leadMirrorSync } from "../../src/services/lead-mirror.js";
import { makeTestDeps, testLogger } from "../helpers/deps.js";

it("the user list is read once, however often it is asked for", async () => {
  const t = makeTestDeps(); let n = 0, fail = true;
  const crm = createZohoCrm({ env: t.deps.env, mapping: t.config.zoho, policy: t.config.policy, clock: t.clock, log: testLogger(), readOnly: true, http: { async request<T>(r: ZohoRequest) { if (r.path === "/users") { n++; if (fail) throw new Error("down"); return { users: [{ id: "1", full_name: "A", email: "a@x.com", status: "active" }] } as T; } return null; } } });
  await expect(crm.listUsers()).rejects.toThrow("down"); fail = false; // a failed read is not kept
  await Promise.all(Array.from({ length: 50 }, () => crm.listUsers())); for (let i = 0; i < 50; i++) await crm.usersAll!(); expect(n).toBe(3);
  t.clock.advance(6 * 60_000); await crm.listUsers(); await crm.usersAll!(); expect(n).toBe(4);
});
it("a sweep never reads live the ready leads it cannot give out", async () => {
  const t = makeTestDeps({ now: "2026-12-24T06:00:00.000Z" }), d = t.deps;
  for (let i = 0; i < 30; i++) t.crm.addLead({ id: `O${i}`, lastName: `O${i}`, leadSource: "Calendly", createdAt: "2026-11-01T00:00:00.000Z" } as never);
  t.crm.addLead({ id: "N1", lastName: "N1", leadSource: "Calendly", createdAt: "2026-12-24T05:00:00.000Z" } as never);
  await leadMirrorSync(d); await saveConfig(d, { ...(await loadConfig(d)), enabled: true, newLeadsFrom: "2026-12-22T00:00:00.000Z" });
  for (const id of [...Array.from({ length: 30 }, (_, i) => `O${i}`), "N1"]) await d.stores.research.create({ zohoLeadId: id, requestKey: id, reason: "new", day: "2026-12-24", status: "skipped", gate: { outcome: "pass", reasons: [], priority: "P2", matchedSignals: [], failedGates: [] } } as never);
  const read: string[] = []; const get = t.crm.getLead.bind(t.crm); t.crm.getLead = async (id) => { read.push(id); return get(id); };
  for (let i = 0; i < 3; i++) { expect((await allocationSweep(d)).assigned).toBe(i ? 0 : 1); t.clock.advance(60_000); }
  expect(read.filter((x) => x.startsWith("O"))).toEqual([]);
});
it("a new lead is in the copy at once; Deals, Tasks and Calls are read every 2 minutes, not every 20 seconds", async () => {
  const t = makeTestDeps(), d = t.deps; await leadMirrorSync(d); await d.stores.kv.set(NEW_LEADS_CURSOR_KEY, d.clock.now().toISOString()); t.clock.advance(5000);
  t.crm.addLead({ id: "N1", lastName: "N1", email: "n@x.com", createdAt: d.clock.now().toISOString() } as never); t.clock.advance(1000); await newLeadsSync(d);
  expect((await d.stores.leadMirror!.query({ ids: ["N1"], limit: 1 })).items[0]).toMatchObject({ id: "N1", createdAt: expect.any(String) });
  let extras = 0; const c = t.crm as unknown as Record<string, unknown>; c.callsChangedAfter = async () => { extras++; return { items: [], nextCursor: null }; }; c.callSummary = async () => ({});
  for (let i = 0; i < 12; i++) { await JOBS.leadMirrorSync(d); t.clock.advance(20_000); } // 4 minutes
  expect(extras).toBeLessThanOrEqual(2);
});

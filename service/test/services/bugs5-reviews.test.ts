/** Bug-hunt 5: #4 reviews list newest first with paging; #15 outreach draft assignee matches the rep's session key. */
import { describe, expect, it } from "vitest";
import { makeTestDeps } from "../helpers/deps.js";
import { draftOutreach } from "../../src/services/outreach.js";

describe("#4 reviews list paging", () => {
  it("newest first, kind-filtered, paged by offset", async () => {
    const t = makeTestDeps();
    for (let i = 0; i < 7; i++) {
      await t.deps.stores.reviews.create({ kind: "lead_quality", record: { type: "lead", id: `l${i}` }, title: `old ${i}`, payload: {}, idempotencyKey: `lq${i}` });
    }
    await t.deps.stores.reviews.create({ kind: "outreach_draft", record: { type: "lead", id: "x" }, title: "draft", payload: {}, idempotencyKey: "od1" });
    const r = t.deps.stores.reviews;
    expect((await r.list({ status: "pending", newestFirst: true, limit: 2 })).map((i) => i.title)).toEqual(["draft", "old 6"]);
    expect((await r.list({ status: "pending", newestFirst: true, limit: 2, offset: 2 })).map((i) => i.title)).toEqual(["old 5", "old 4"]);
    expect((await r.list({ kind: "outreach_draft", status: "pending", newestFirst: true, limit: 2 })).map((i) => i.title)).toEqual(["draft"]);
    expect((await r.list({ status: "pending", limit: 1 }))[0]?.title).toBe("old 0");
  });
});

describe("#15 outreach draft for an email-only rep", () => {
  it("assigns to the rep's Zoho user id resolved by email, so ownerKey matches", async () => {
    const t = makeTestDeps();
    t.crm.addUser({ id: "zu_9", name: "Rep", email: "Rep@Example.com", role: "salesperson", active: true } as never);
    const lead = t.crm.addLead({ lastName: "L", firstName: "F", company: "Co", ownerId: "rep_1", email: "l@co.example", status: "assigned", salesOsManaged: true });
    await t.deps.stores.kv.set("alloc:config", JSON.stringify({ enabled: true, reps: [{ key: "repC", name: "C", email: "rep@example.com", active: true }] }));
    await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({ [lead.id]: { leadId: lead.id, tier: "A", leadType: "form", rowId: null, rep: "repC", assignedAt: "2026-11-20T00:00:00Z", slaDueAt: "2026-11-20T01:00:00Z", reassignAt: "2026-11-20T02:00:00Z", missedBy: [], warned: {}, overrides: 0, calls: [], log: [] } }));
    (t.deps.llm as unknown as { structured: unknown }).structured = async () => ({ body: "Hi", talkingPoints: [], riskFlags: [] });
    expect((await draftOutreach(t.deps, lead, 0, "email")).assigneeId).toBe("zu_9");
  });
  it("falls back to the lowercased email when no CRM user matches", async () => {
    const t = makeTestDeps();
    const lead = t.crm.addLead({ lastName: "L", firstName: "F", company: "Co", ownerId: "rep_1", email: "l@co.example", status: "assigned", salesOsManaged: true });
    await t.deps.stores.kv.set("alloc:config", JSON.stringify({ enabled: true, reps: [{ key: "repD", name: "D", email: "Nobody@Example.com", active: true }] }));
    await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({ [lead.id]: { leadId: lead.id, tier: "A", leadType: "form", rowId: null, rep: "repD", assignedAt: "2026-11-20T00:00:00Z", slaDueAt: "2026-11-20T01:00:00Z", reassignAt: "2026-11-20T02:00:00Z", missedBy: [], warned: {}, overrides: 0, calls: [], log: [] } }));
    (t.deps.llm as unknown as { structured: unknown }).structured = async () => ({ body: "Hi", talkingPoints: [], riskFlags: [] });
    expect((await draftOutreach(t.deps, lead, 0, "email")).assigneeId).toBe("nobody@example.com");
  });
});

/** Bug-hunt 4 fixes: #11 manager counts, #12 draft assignee, #15 /metrics access, #18 handover owner, #21 duplicates, #22 names. */
import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { makeTestDeps } from "../helpers/deps.js";
import { leadMirrorSync } from "../../src/services/lead-mirror.js";
import { leadCountRows } from "../../src/http/routes/manager.js";
import { draftOutreach } from "../../src/services/outreach.js";
import { applyReviewDecision, ReviewValidationError } from "../../src/review/actions.js";
import { buildServer } from "../../src/http/server.js";
import { renderMetrics } from "../../src/http/metrics.js";
import { computeOverview } from "../../src/core/index.js";
import { findResearchedDuplicate } from "../../src/services/duplicates.js";
import { reconciliation } from "../../src/jobs/index.js";
import type { HttpServices } from "../../src/http/types.js";

describe("#11 manager counts use locally saved owner changes", () => {
  it("tallies a patched lead under its new owner", async () => {
    const t = setupEnrichment({ config: { enrichment: { leadMirror: {} } } });
    for (const id of ["a", "b"]) t.crm.addLead({ id, lastName: id, firstName: "F", company: id, ownerId: "rep_1", status: "Untouched Lead", createdAt: "2026-02-20T00:00:00.000Z", modifiedAt: "2026-01-01T00:00:00.000Z" } as never);
    await leadMirrorSync(t.deps);
    const raw = await leadCountRows(t.deps);
    expect(raw.find((r) => r.ownerId === "rep_1")?.n).toBe(2);
    const crm = t.deps.crm as unknown as Record<string, unknown>;
    const patches = new Map([["b", { patch: { ownerId: "rep_2" } }]]);
    crm.leadPatchSnapshot = async () => patches;
    crm.applyLeadPatches = async (items: Array<{ id: string }>, snap: typeof patches) => items.map((l) => (snap.has(l.id) ? { ...l, ...snap.get(l.id)!.patch } : l));
    const rows = await leadCountRows(t.deps);
    expect(rows.find((r) => r.ownerId === "rep_1")?.n).toBe(1);
    expect(rows.find((r) => r.ownerId === "rep_2")?.n).toBe(1);
  });
});

describe("#12 outreach draft goes to the allocated rep", () => {
  it("assignee is the allocated rep, not the Zoho owner", async () => {
    const t = makeTestDeps();
    const lead = t.crm.addLead({ lastName: "L", firstName: "F", company: "Co", ownerId: "rep_1", email: "l@co.example", status: "assigned", salesOsManaged: true });
    await t.deps.stores.kv.set("alloc:config", JSON.stringify({ enabled: true, reps: [{ key: "repB", name: "B", zohoUserId: "rep_2", active: true }] }));
    await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({ [lead.id]: { leadId: lead.id, tier: "A", leadType: "form", rowId: null, rep: "repB", assignedAt: "2026-11-20T00:00:00Z", slaDueAt: "2026-11-20T01:00:00Z", reassignAt: "2026-11-20T02:00:00Z", missedBy: [], warned: {}, overrides: 0, calls: [], log: [] } }));
    const llm = t.deps.llm as unknown as { structured: unknown };
    llm.structured = async () => ({ body: "Hi", talkingPoints: [], riskFlags: [] });
    const item = await draftOutreach(t.deps, lead, 0, "email");
    expect(item.assigneeId).toBe("rep_2");
  });
});

describe("#15 /metrics access", () => {
  const svc = {} as HttpServices;
  it("requires the bearer token when METRICS_TOKEN is set, and /healthz stays public", async () => {
    process.env.METRICS_TOKEN = "tok";
    const t = makeTestDeps({ env: { ALLOWED_EMAIL_DOMAINS: "example.com" } });
    const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: svc });
    expect((await app.inject({ method: "GET", url: "/metrics" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/metrics", headers: { authorization: "Bearer nope" } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/metrics", headers: { authorization: "Bearer tok" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
    delete process.env.METRICS_TOKEN;
  });
  it("without a token, a proxied caller needs a signed-in ops_admin", async () => {
    const t = makeTestDeps({ env: { ALLOWED_EMAIL_DOMAINS: "example.com" } });
    const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: svc });
    const r = await app.inject({ method: "GET", url: "/metrics", headers: { "x-forwarded-for": "8.8.8.8" } });
    expect(r.statusCode).toBe(401);
  });
  it("counts pending reviews with one grouped count (no row listing)", async () => {
    const t = makeTestDeps();
    t.deps.stores.reviews.list = async () => { throw new Error("list must not be used"); };
    expect(await renderMetrics(t.deps, new Date())).toContain("reviews_pending_by_kind");
  });
});

describe("#18 handover receiving owner must be an active CRM user", () => {
  async function ho(owner: string) {
    const t = makeTestDeps();
    const opp = t.crm.addOpportunity({ name: "Deal", stage: "won", ownerId: "rep_1", salesOsManaged: true });
    t.crm.addUser({ id: "gone", name: "Gone", email: "gone@example.com", role: "salesperson", active: false } as never);
    const item = await t.deps.stores.reviews.create({
      kind: "handover", record: { type: "opportunity", id: opp.id }, assigneeId: "rep_1", title: "h",
      payload: { opportunityId: opp.id, checklist: [{ item: "x", done: true }], receivingOwnerId: owner }, idempotencyKey: `ho:${opp.id}`,
    });
    return { t, opp, item };
  }
  for (const bad of ["typo_id", "gone"]) {
    it(`rejects ${bad}`, async () => {
      const { t, opp, item } = await ho(bad);
      await expect(applyReviewDecision(t.deps, item.id, { status: "approved", by: "rep_1", role: "salesperson" })).rejects.toBeInstanceOf(ReviewValidationError);
      expect(t.crm.opportunities.get(opp.id)!.stage).toBe("won");
    });
  }
  it("accepts an active user (whitespace trimmed)", async () => {
    const { t, opp, item } = await ho(" rep_2 ");
    await applyReviewDecision(t.deps, item.id, { status: "approved", by: "rep_1", role: "salesperson" });
    expect(t.crm.opportunities.get(opp.id)!.stage).toBe("delivery_in_progress");
  });
});

describe("#21 same person is detected", () => {
  it("finds an already-researched open lead by email or phone and reconciliation lists phone duplicates", async () => {
    const t = setupEnrichment({ config: { enrichment: { leadMirror: {} } } });
    t.crm.addLead({ id: "a", lastName: "A", company: "Co", email: "Pri@Co.example", phone: "+91 98765 43210", ownerId: "rep_1", status: "assigned", salesOsManaged: true, createdAt: "2026-02-20T00:00:00.000Z", modifiedAt: "2026-01-01T00:00:00.000Z" } as never);
    t.crm.addLead({ id: "b", lastName: "B", company: "Co", email: "other@co.example", phone: "09876543210", ownerId: "rep_1", status: "assigned", salesOsManaged: true, createdAt: "2026-02-21T00:00:00.000Z", modifiedAt: "2026-01-01T00:00:00.000Z" } as never);
    await leadMirrorSync(t.deps);
    expect(await findResearchedDuplicate(t.deps, { id: "b", email: "pri@co.example", phone: "x" })).toBeNull();
    await t.deps.stores.research.create({ zohoLeadId: "a", requestKey: "research:a:2026-11-01", reason: "manual" as never, day: "2026-11-01", status: "skipped" });
    const byEmail = await findResearchedDuplicate(t.deps, { id: "b", email: "pri@co.example" });
    expect(byEmail?.leadId).toBe("a");
    expect(byEmail?.reason).toMatch(/already researched/);
    expect((await findResearchedDuplicate(t.deps, { id: "b", phone: "09876543210" }))?.leadId).toBe("a");
    expect(await findResearchedDuplicate(t.deps, { id: "a", email: "Pri@Co.example", phone: "+91 98765 43210" })).toBeNull();
    const rep = await reconciliation(t.deps);
    expect(rep.duplicatePhones).toEqual([{ phone: "9876543210", leadIds: ["a", "b"] }]);
  });
});

describe("#22 lead names never show empty parentheses", () => {
  it("drops the company suffix and falls back to company or id", () => {
    const sla = makeTestDeps().deps.config.sla;
    const mk = (o: Record<string, unknown>) => ({ id: "L9", lastName: "", firstName: "", company: "", status: "assigned", salesOsManaged: true, converted: false, createdAt: "2026-01-01T00:00:00Z", lastContactedAt: "2026-01-01T00:00:00Z", ...o });
    const ov = computeOverview({ leads: [mk({ firstName: "Priya", lastName: "Shah" }), mk({ id: "L8" }), mk({ id: "L7", company: "Acme" })] as never, opportunities: [], tasksByRecord: {}, now: new Date("2026-11-20T00:00:00Z"), sla });
    const names = ov.stale.map((s) => s.name);
    expect(names.length).toBeGreaterThan(0);
    for (const n of names) expect(n).not.toMatch(/\(\s*\)|^\s*\(/);
    expect(names).toContain("Priya Shah");
    expect(names).toContain("L8");
  });
});

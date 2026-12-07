import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { failStuckResearch, newLeadsSync, NEW_LEADS_CURSOR_KEY } from "../../src/jobs/enrichment.js";
import { evaluateLead, INTERRUPTED_ERROR } from "../../src/research/orchestrator.js";
import { enqueueEnrichment } from "../../src/enrichment/index.js";

const GATED = { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall", skipWhenWorkEmail: false } } as never;
function setup(config: Record<string, unknown> = {}) {
  const t = setupEnrichment({ config: { ...(GATED as object), ...config } as never });
  const add = (id: string, over: Record<string, unknown> = {}) => t.crm.addLead({
    id, lastName: "Rao", firstName: "Asha", company: "Acme", title: "CFO", email: `asha@acme-${id}.com`, country: "US",
    employeeCount: 50, industry: "Software", ownerId: "rep_1", ...over,
  });
  return { t, add };
}

describe("#3 capped new leads are retried by newLeadsSync", () => {
  it("the cursor stops before the capped lead, so the next run researches it", async () => {
    const { t, add } = setup({ enrichment: { ...(GATED as { enrichment: object }).enrichment, research: { newLeadDailyCap: 1 } } });
    await t.deps.stores.kv.set(NEW_LEADS_CURSOR_KEY, "2026-03-01T00:00:00.000Z");
    add("L1", { createdAt: "2026-03-02T00:00:00.000Z" } as never);
    add("L2", { createdAt: "2026-03-02T00:00:05.000Z" } as never);
    const r1 = await newLeadsSync(t.deps);
    expect(r1.queued).toBe(1);
    expect(r1.capped).toBe(1);
    expect(r1.cursor < "2026-03-02T00:00:05.000Z").toBe(true);
    expect(r1.cursor >= "2026-03-02T00:00:00.000Z").toBe(true);
    // Next day the cap is fresh: L2 is still reachable (L1 is skipped as recently researched).
    t.clock.set(new Date(Date.parse("2026-03-03T05:30:00.000Z")));
    const r2 = await newLeadsSync(t.deps);
    expect(r2.queued).toBeGreaterThanOrEqual(1);
    expect((await t.deps.stores.research.forLead("L2")).length).toBe(1);
  });
});

describe("#18/#19 stuck research", () => {
  it("a new lead cut off by a restart is failed and re-queued at once", async () => {
    const { t, add } = setup();
    add("L1");
    await t.deps.stores.research.create({ zohoLeadId: "L1", requestKey: "research:L1:x", reason: "new", day: "2026-03-02", status: "requested" });
    const n = await failStuckResearch(t.deps, { before: new Date(Date.now() + 1000).toISOString(), why: INTERRUPTED_ERROR });
    expect(n).toBe(1);
    const rows = await t.deps.stores.research.forLead("L1");
    expect(rows.map((r) => r.status).sort()).toEqual(["failed", "requested"]);
  });

  it("the deploy sweep leaves rows queued or sent in the last 10 minutes to the old container; older ones are failed", async () => {
    const { t, add } = setup();
    add("L1"); add("L2");
    const now = t.deps.clock.now().getTime();
    await t.deps.stores.research.create({ zohoLeadId: "L1", requestKey: "research:L1:x", reason: "backfill", day: "2026-03-02", status: "requested" });
    t.clock.set(new Date(now + 20 * 60_000));
    await t.deps.stores.research.create({ zohoLeadId: "L2", requestKey: "research:L2:x", reason: "backfill", day: "2026-03-02", status: "requested" });
    t.clock.set(new Date(now + 24 * 60_000));
    const boot = t.deps.clock.now().getTime();
    const n = await failStuckResearch(t.deps, { before: new Date(boot).toISOString(), why: INTERRUPTED_ERROR, skipDispatchedAfter: new Date(boot - 600_000).toISOString(), requeue: false });
    expect(n).toBe(1);
    expect((await t.deps.stores.research.forLead("L1"))[0]!.status).toBe("failed"); // queued 24 minutes before boot
    expect((await t.deps.stores.research.forLead("L2"))[0]!.status).toBe("requested"); // queued 4 minutes before boot
  });

  it("an on-demand request is failed but not re-queued", async () => {
    const { t, add } = setup();
    add("L1");
    await t.deps.stores.research.create({ zohoLeadId: "L1", requestKey: "research:L1:x", reason: "on_demand", day: "2026-03-02", status: "requested" });
    await failStuckResearch(t.deps, { before: new Date(Date.now() + 1000).toISOString(), why: INTERRUPTED_ERROR });
    expect((await t.deps.stores.research.forLead("L1")).map((r) => r.status)).toEqual(["failed"]);
  });

  it("a row that never reached the AI gets its reserved credit back", async () => {
    const { t, add } = setup();
    add("L1");
    const day = "2026-03-02";
    expect(await t.deps.stores.enrichment.reserveCredit("research", day, "backfill", 5)).toBe(true);
    await t.deps.stores.research.create({ zohoLeadId: "L1", requestKey: "research:L1:x", reason: "backfill", day, status: "requested" });
    await failStuckResearch(t.deps, { before: new Date(Date.now() + 1000).toISOString(), requeue: false });
    const used = (await t.deps.stores.enrichment.creditsUsed(day)).find((u) => u.provider === "research" && u.bucket === "backfill")?.used ?? 0;
    expect(used).toBe(0);
  });
});

const apolloUsed = (rows: { provider: string; used: number }[]) => rows.filter((r) => r.provider === "apollo").reduce((a, r) => a + r.used, 0);

describe("#22 provider auth failure", () => {
  it("a 402 from Apollo releases the credit; a 500 keeps it", async () => {
    const t = setupEnrichment({ config: { enrichment: { providers: ["apollo"] } } as never });
    t.crm.addLead({ id: "A", lastName: "a", company: "c", email: "a@c.com" });
    t.crm.addLead({ id: "B", lastName: "b", company: "d", email: "b@d.com" });
    const day = (t.deps.clock.now().toISOString()).slice(0, 10);
    t.apollo.next = new Error("apollo match 402: out of credits");
    await enqueueEnrichment(t.deps, "A", { reason: "backfill" });
    await t.drain();
    expect(apolloUsed(await t.deps.stores.enrichment.creditsUsed(day))).toBe(0);
    t.apollo.next = new Error("apollo match 500: boom");
    await enqueueEnrichment(t.deps, "B", { reason: "backfill" });
    await t.drain();
    expect(apolloUsed(await t.deps.stores.enrichment.creditsUsed(day))).toBe(1);
  });
});

describe("#24 re-research keeps a manager's review", () => {
  it("an approval survives a forced re-research that comes back stricter", async () => {
    const { t, add } = setup();
    add("L1");
    await evaluateLead(t.deps, "L1", { reason: "on_demand" });
    await t.drain();
    const first = (await t.deps.stores.research.forLead("L1"))[0]!;
    const review = { decision: "approve" as const, by: "Mgr", at: "2026-03-02T00:00:00.000Z", heldFor: ["x"] };
    await t.deps.stores.research.setGate(first.id, { ...first.gate!, review });
    t.clock.set(new Date(Date.parse("2026-03-04T05:30:00.000Z")));
    await evaluateLead(t.deps, "L1", { reason: "on_demand", force: true, noEnrich: true });
    await t.drain();
    const rows = await t.deps.stores.research.forLead("L1");
    const done = rows.filter((r) => r.status === "done");
    expect(done.length).toBe(2);
    expect(done[0]!.gate?.review).toMatchObject({ decision: "approve", by: "Mgr" });
    expect(done[0]!.gate?.outcome).toBe("pass");
  });
});

describe("re-research keeps Clay's facts loaded from outside (7 Dec 2026 held-lead Clay run)", () => {
  it("the Clay company record and the person's Clay title carry over to the new research", async () => {
    const { t, add } = setup();
    add("L1");
    await evaluateLead(t.deps, "L1", { reason: "on_demand" });
    await t.drain();
    const first = (await t.deps.stores.research.forLead("L1"))[0]!;
    const clayCompany = { name: "Acme", size: "11-50", employees: 20, country: "US", industry: null, linkedin: null, at: "2026-03-02T00:00:00.000Z" };
    const clayPoc = { title: "Founder", company: "Acme", linkedinUrl: null, at: "2026-03-02T00:00:00.000Z" };
    await t.deps.stores.research.setData(first.id, { ...first.data!, clayCompany, clayPoc });
    t.clock.set(new Date(Date.parse("2026-03-04T05:30:00.000Z")));
    await evaluateLead(t.deps, "L1", { reason: "on_demand", force: true, noEnrich: true });
    await t.drain();
    const done = (await t.deps.stores.research.forLead("L1")).filter((r) => r.status === "done");
    expect(done.length).toBe(2);
    expect(done[0]!.id).not.toBe(first.id);
    expect(done[0]!.data?.clayCompany).toEqual(clayCompany);
    expect(done[0]!.data?.clayPoc).toEqual(clayPoc);
  });
});

describe("bug 4: a manager's rejection survives re-research", () => {
  it("a forced re-research that passes still ends as hold, and is not enriched", async () => {
    const { t, add } = setup();
    add("L1");
    await evaluateLead(t.deps, "L1", { reason: "on_demand" });
    await t.drain();
    const first = (await t.deps.stores.research.forLead("L1"))[0]!;
    expect(first.gate?.outcome).toBe("pass");
    const review = { decision: "reject" as const, by: "Mgr", at: "2026-03-02T00:00:00.000Z", heldFor: ["manager_rejected"] };
    await t.deps.stores.research.setGate(first.id, { ...first.gate!, outcome: "hold", review });
    t.clock.set(new Date(Date.parse("2026-03-04T05:30:00.000Z")));
    await evaluateLead(t.deps, "L1", { reason: "on_demand", force: true, noEnrich: false });
    await t.drain();
    const done = (await t.deps.stores.research.forLead("L1")).filter((r) => r.status === "done");
    expect(done.length).toBe(2);
    expect(done[0]!.gate?.outcome).toBe("hold");
    expect(done[0]!.gate?.review).toMatchObject({ decision: "reject", by: "Mgr" });
    expect(done[0]!.gate?.reasons).toContain("manager_rejected");
  });
});

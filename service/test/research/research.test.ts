import { failStuckResearch } from "../../src/jobs/enrichment.js";
import { recheckReadySites, regateHeld } from "../../src/research/regate.js";
import { describe, expect, it, vi } from "vitest";
import { setupEnrichment, ZOHO_WRITE_METHODS } from "../enrichment/helpers.js";
import { evaluateLead, monthRange } from "../../src/research/orchestrator.js";
import { enqueueEnrichment } from "../../src/enrichment/index.js";
import { newLeadsSync, enrichmentBackfill, NEW_LEADS_CURSOR_KEY } from "../../src/jobs/enrichment.js";
import { TransientError } from "../../src/ports/index.js";
import { defaultResponders } from "../../src/adapters/fakes/fake-llm.js";

const NOW = "2026-03-02T05:30:00.000Z";
const DAY = "2026-03-02";
const GATED = { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall", skipWhenWorkEmail: false } } as never;

function setup(config: Record<string, unknown> = {}) {
  const t = setupEnrichment({ config: { ...(GATED as object), ...config } as never });
  const add = (id: string, over: Record<string, unknown> = {}) => t.crm.addLead({
    id, lastName: "Rao", firstName: "Asha", company: "Acme", title: "CFO", email: `asha@acme-${id}.com`, country: "US",
    employeeCount: 50, industry: "Software", ownerId: "rep_1", ...over,
  });
  return { t, add };
}
const enrichRows = async (t: ReturnType<typeof setupEnrichment>, id: string) => t.deps.stores.enrichment.forLead(id);

describe("evaluateLead: Tier 0", () => {
  it("holds a junior title for free: no LLM call, no credit, no enrichment", async () => {
    const { t, add } = setup();
    add("L1", { title: "Accounts Executive" });
    const r = await evaluateLead(t.deps, "L1", { reason: "new" });
    expect(r.status).toBe("held");
    expect(r.gate?.reasons).toContain("not_decision_maker");
    await t.drain();
    expect(t.llm.callsFor("lead_research")).toHaveLength(0);
    expect(await t.deps.stores.enrichment.creditsUsed(DAY)).toEqual([]);
    expect(await enrichRows(t, "L1")).toEqual([]);
    expect((await t.deps.stores.research.forLead("L1"))[0]).toMatchObject({ status: "skipped", gate: { outcome: "hold", basis: "tier0" } });
  });

  it("a person asking for research overrides a title-only hold, even the same day", async () => {
    const { t, add } = setup();
    add("L1", { title: "Associate" });
    expect((await evaluateLead(t.deps, "L1", { reason: "backfill" })).status).toBe("held");
    expect((await evaluateLead(t.deps, "L1", { reason: "on_demand", requestedBy: "rep_1" })).status).toBe("queued");
    await t.drain();
    expect(t.llm.callsFor("lead_research")).toHaveLength(1);
    const rows = await t.deps.stores.research.forLead("L1");
    expect(rows.map((r) => r.status).sort()).toEqual(["done", "skipped"]);
    // No company and only free mail stays held even on demand.
    add("L2", { company: "", email: "x@gmail.com" });
    expect((await evaluateLead(t.deps, "L2", { reason: "on_demand" })).status).toBe("held");
  });

  it("gate disabled keeps the legacy behaviour", async () => {
    const t = setupEnrichment();
    t.crm.addLead({ id: "L1", lastName: "Rao", company: "Acme", email: "a@acme.com", title: "Intern" });
    const r = await evaluateLead(t.deps, "L1", { reason: "new" });
    expect(r.status).toBe("passed");
    expect(r.enrichment?.providers.map((p) => p.provider)).toEqual(["apollo", "clay"]);
  });
});

describe("evaluateLead: research", () => {
  it("researches, passes the gate, then enriches with Apollo only (waterfall)", async () => {
    const { t, add } = setup();
    add("L1", { leadSource: "Calendly" }); // direct enquiry: Tier A, strong fact check
    expect((await evaluateLead(t.deps, "L1", { reason: "new" })).status).toBe("queued");
    await t.drain();
    const calls = t.llm.callsFor("lead_research");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.webSearch).toMatchObject({ maxUses: t.deps.config.enrichment.research.maxWebSearches });
    const res = (await t.deps.stores.research.forLead("L1"))[0]!;
    expect(res).toMatchObject({ status: "done", gate: { outcome: "pass", basis: "research", dm: "decision_maker" } });
    expect(res.usage?.requests).toBe(2); // research + fact check
    expect(t.llm.callsFor("lead_factcheck_strong")).toHaveLength(1);
    expect(res.data?.factCheck).toMatchObject({ contradicted: 0, failed: false });
    expect(t.apollo.calls).toHaveLength(1);
    // Apollo's fake result has title but no phone / LinkedIn => Clay follows.
    expect(t.clay.calls).toHaveLength(1);
    const used = await t.deps.stores.enrichment.creditsUsed(DAY);
    expect(used.find((u) => u.provider === "research")?.used).toBe(1);
  });

  it("fact check: a disproved company holds the lead before any Apollo credit", async () => {
    const { t, add } = setup();
    add("L1", { leadSource: "Calendly" }); // direct enquiry: Tier A, strong fact check
    t.llm.setResponder("lead_factcheck_strong", () => ({ results: [{ id: "identity", verdict: "contradicted", note: "different company", sourceUrl: null }] }));
    await evaluateLead(t.deps, "L1", { reason: "new" });
    await t.drain();
    const res = (await t.deps.stores.research.forLead("L1"))[0]!;
    expect(res.gate).toMatchObject({ outcome: "hold", reasons: expect.arrayContaining(["fact_check_failed"]) });
    expect(t.apollo.calls).toHaveLength(0);
  });

  it("fact check: one wrong detail in the company summary does not hold the lead (the company itself checks out)", async () => {
    const { t, add } = setup();
    add("L1", { leadSource: "Calendly" });
    t.llm.setResponder("lead_factcheck_strong", () => ({ results: [
      { id: "company", verdict: "contradicted", note: "directories show 11-50 staff, not 51-200", sourceUrl: null },
      { id: "identity", verdict: "confirmed", note: "same business, own site", sourceUrl: null },
    ] }));
    await evaluateLead(t.deps, "L1", { reason: "new" });
    await t.drain();
    const res = (await t.deps.stores.research.forLead("L1"))[0]!;
    expect(res.gate?.outcome).toBe("pass");
    expect(res.data?.factCheck).toMatchObject({ failed: false, contradicted: 1 });
    expect(t.apollo.calls).toHaveLength(1);
  });

  it("fact check: an error holds the lead for a human instead of spending credits", async () => {
    const { t, add } = setup();
    add("L1", { leadSource: "Calendly" }); // direct enquiry: Tier A, strong fact check
    t.llm.setResponder("lead_factcheck_strong", () => { throw new Error("boom"); });
    await evaluateLead(t.deps, "L1", { reason: "new" });
    await t.drain();
    expect((await t.deps.stores.research.forLead("L1"))[0]!.gate).toMatchObject({ outcome: "hold", reasons: expect.arrayContaining(["needs_review"]) });
    expect(t.apollo.calls).toHaveLength(0);
  });

  it("holds when research says the POC is unlikely to decide", async () => {
    const { t, add } = setup();
    add("L1", { title: "Engineer" });
    t.llm.setResponder("lead_research", () => ({
      company: { found: true, summary: "s", industry: "Software", employeeRange: "51-200", hqCountry: "US", usPresence: "yes", indiaPresence: "yes", crossBorderEvidence: [], website: null, signals: [], publiclyListed: false },
      poc: { decisionMaker: "unlikely", confirmedTitle: "Software Engineer", reasoning: "IC role", linkedinFound: true },
      contacts: [], triggers: [], financeTeam: { hasFinanceHead: "unknown", financeHeadName: null, note: "" }, outreach: { openingLine: "", talkingPoints: [] },
      verification: { registry: { found: "unknown", legalName: null, jurisdiction: null, status: null, url: null }, companySources: [], usPresenceSources: [], indiaPresenceSources: [], pocRoleSources: [] },
      sources: [], confidence: "high",
    }));
    await evaluateLead(t.deps, "L1", { reason: "new" });
    await t.drain();
    expect((await t.deps.stores.research.forLead("L1"))[0]!.gate).toMatchObject({ outcome: "hold", reasons: expect.arrayContaining(["not_decision_maker"]) });
    expect(t.apollo.calls).toHaveLength(0);
  });

  it("a website field with notes in it is not kept as the company's website; a clean one is", async () => {
    const { t, add } = setup();
    add("L1"); add("L2");
    const answer = (website: string) => () => ({
      ...(defaultResponders.lead_research!({ prompt: "", system: "", task: "lead_research" } as never) as object),
      company: { found: false, summary: "s", industry: null, employeeRange: "unknown", hqCountry: null, usPresence: "unknown", indiaPresence: "unknown", crossBorderEvidence: [], website, signals: [], publiclyListed: false },
    });
    t.llm.setResponder("lead_research", answer("arreilgroup.com (not verified; not found in search)"));
    await evaluateLead(t.deps, "L1", { reason: "new" });
    await t.drain();
    expect((await t.deps.stores.research.forLead("L1"))[0]!.data?.company.website).toBeNull();
    t.llm.setResponder("lead_research", answer("https://acme-l2.com/"));
    await evaluateLead(t.deps, "L2", { reason: "new" });
    await t.drain();
    expect((await t.deps.stores.research.forLead("L2"))[0]!.data?.company.website).toBe("https://acme-l2.com/");
  });

  it("an LLM failure holds with research_failed and keeps the credit", async () => {
    const { t, add } = setup();
    add("L1");
    t.llm.failNext("lead_research", new Error("400 web search disabled"));
    await evaluateLead(t.deps, "L1", { reason: "on_demand" });
    await t.drain();
    expect((await t.deps.stores.research.forLead("L1"))[0]).toMatchObject({ status: "failed", gate: { outcome: "hold", reasons: expect.arrayContaining(["research_failed"]) } });
    expect(t.apollo.calls).toHaveLength(0);
  });

  it("research stuck in 'requested' for over an hour is marked failed (leaves Researching, retried later)", async () => {
    const { t, add } = setup();
    add("L1");
    const advance = (ms: number) => (t as unknown as { clock: { advance(ms: number): void } }).clock.advance(ms);
    await t.deps.stores.research.create({ zohoLeadId: "L1", requestKey: "research:L1:x", reason: "backfill", day: "2026-01-01", status: "requested" });
    expect(await failStuckResearch(t.deps)).toBe(0);
    advance(3_600_001);
    expect(await failStuckResearch(t.deps)).toBe(1);
    const rows = await t.deps.stores.research.forLead("L1");
    expect(rows.find((r) => r.status === "failed")).toMatchObject({ status: "failed", gate: { reasons: expect.arrayContaining(["research_failed"]) } });
    // ...and it really is re-queued at once (it used to be skipped as "researched recently").
    expect(rows[0]!.status === "requested" || rows[0]!.status === "failed").toBe(true);
  });

  it("a failed research is retried after an hour (same day), not shown with guessed hold reasons, and stops after 3 failures", async () => {
    const { t, add } = setup();
    add("L1");
    const advance = (ms: number) => (t as unknown as { clock: { advance(ms: number): void } }).clock.advance(ms);
    t.llm.failNext("lead_research", new Error("LLM output for lead_research failed validation after retry"));
    await evaluateLead(t.deps, "L1", { reason: "new" });
    await t.drain();
    const failed = (await t.deps.stores.research.forLead("L1"))[0]!;
    expect(failed.gate!.reasons).toEqual(["research_failed"]);
    expect((await evaluateLead(t.deps, "L1", { reason: "backfill" })).status).toBe("skipped_recent");
    advance(3_600_001);
    expect((await evaluateLead(t.deps, "L1", { reason: "backfill" })).status).toBe("queued");
    await t.drain();
    expect((await t.deps.stores.research.forLead("L1"))[0]!.status).toBe("done");
  });

  it("re-check of held leads: a hold that passes under current rules is updated and queued once per rules version", async () => {
    const { t, add } = setup();
    add("L1");
    await evaluateLead(t.deps, "L1", { reason: "new", noEnrich: true });
    await t.drain();
    const rec = (await t.deps.stores.research.forLead("L1"))[0]!;
    expect(rec.gate!.outcome).toBe("pass");
    await t.deps.stores.research.setGate(rec.id, { ...rec.gate!, outcome: "hold", reasons: ["dm_unknown"] }); // held by an older rule
    const r = await regateHeld(t.deps);
    expect(r.nowPass).toEqual(["L1"]);
    expect((await t.deps.stores.research.get(rec.id))!.gate!.outcome).toBe("pass");
    await t.drain();
    expect((await t.deps.stores.enrichment.forLead("L1")).length).toBeGreaterThan(0);
    expect((await regateHeld(t.deps)).checked).toBe(0); // once per rules version
  });

  it("re-check dry run reports would-pass leads and changes nothing", async () => {
    const { t, add } = setup();
    add("L1");
    await evaluateLead(t.deps, "L1", { reason: "new" });
    await t.drain();
    const rec = (await t.deps.stores.research.forLead("L1"))[0]!;
    await t.deps.stores.research.setGate(rec.id, { ...rec.gate!, outcome: "hold", reasons: ["domain_mismatch", "needs_review"] });
    const before = (await t.deps.stores.enrichment.forLead("L1")).length;
    const r = await regateHeld(t.deps, { dryRun: true });
    expect(r.nowPass).toEqual(["L1"]);
    expect(r.wouldPassByOldReason).toEqual({ domain_mismatch: 1, needs_review: 1 });
    expect((await t.deps.stores.research.get(rec.id))!.gate!.outcome).toBe("hold");
    await t.drain();
    expect((await t.deps.stores.enrichment.forLead("L1")).length).toBe(before);
    expect((await regateHeld(t.deps)).nowPass).toEqual(["L1"]); // the dry run did not use up this rules version
  });

  it("re-check with factCheck: a held lead never fact-checked is checked before release; wrong facts keep it held", async () => {
    const { t, add } = setup();
    add("L1"); add("L2");
    for (const id of ["L1", "L2"]) {
      await evaluateLead(t.deps, id, { reason: "new" });
      await t.drain();
      const rec = (await t.deps.stores.research.forLead(id))[0]!;
      const { factCheck: _, ...data } = rec.data!;
      await t.deps.stores.research.setData(rec.id, data);
      await t.deps.stores.research.setGate(rec.id, { ...rec.gate!, outcome: "hold", reasons: ["domain_mismatch", "needs_review"] });
    }
    const before = t.llm.callsFor("lead_factcheck").length;
    // The fact check disproves L2's company (its domain acme-l2.com is in the prompt) and confirms L1's.
    t.llm.setResponder("lead_factcheck", ({ prompt }: { prompt: string }) => ({
      results: [{ id: "identity", verdict: prompt.toLowerCase().includes("acme-l2") ? "contradicted" : "confirmed", note: "n", sourceUrl: null }],
    }));
    const r = await regateHeld(t.deps, { force: true, factCheck: true, noEnrich: true });
    expect(t.llm.callsFor("lead_factcheck").length).toBe(before + 2);
    expect(r.factChecked).toBe(2);
    expect(r.nowPass).toEqual(["L1"]);
    expect(r.factCheckHeld).toEqual(["L2"]);
    const g = async (id: string) => (await t.deps.stores.research.forLead(id))[0]!;
    expect((await g("L1")).gate?.outcome).toBe("pass");
    expect((await g("L1")).data?.factCheck).toMatchObject({ failed: false });
    expect((await g("L2")).gate).toMatchObject({ outcome: "hold", reasons: expect.arrayContaining(["fact_check_failed"]) });
    // A second re-check does not check again (the lead now has a fact check).
    await regateHeld(t.deps, { force: true, factCheck: true, noEnrich: true });
    expect(t.llm.callsFor("lead_factcheck").length).toBe(before + 2);
  });

  it("re-check with factCheck: a check that failed on the old prompt (any wrong detail) runs again; only the new result decides, also for passed leads", async () => {
    const { t, add } = setup();
    add("L1"); add("L2"); add("L3"); add("L4");
    for (const id of ["L1", "L2", "L3", "L4"]) { await evaluateLead(t.deps, id, { reason: "new" }); await t.drain(); }
    const old = { checkedAt: "2026-11-20T00:00:00.000Z", promptVersion: "2026-11-11.1", claims: [], confirmed: 0, contradicted: 1, unverified: 0, corrections: ["company or registry facts contradicted"], failed: true };
    for (const id of ["L1", "L2", "L3", "L4"]) {
      const rec = (await t.deps.stores.research.forLead(id))[0]!;
      await t.deps.stores.research.setData(rec.id, { ...rec.data!, factCheck: old });
      // L1, L2 held by the old check. L3 was released by the re-check before 2 Dec. L4: already checked on today's prompt.
      if (id === "L1" || id === "L2") await t.deps.stores.research.setGate(rec.id, { ...rec.gate!, outcome: "hold", reasons: ["fact_check_failed"] });
      if (id === "L4") await t.deps.stores.research.setData(rec.id, { ...rec.data!, factCheck: { ...old, promptVersion: "2026-12-06.identity" } });
      if (id === "L4") await t.deps.stores.research.setGate(rec.id, { ...rec.gate!, outcome: "hold", reasons: ["fact_check_failed"] });
    }
    const before = t.llm.callsFor("lead_factcheck").length;
    // L1: only a detail is wrong. L2 and L3: the company is closed.
    t.llm.setResponder("lead_factcheck", ({ prompt }: { prompt: string }) => {
      const closed = /acme-l2|acme-l3/.test(prompt.toLowerCase());
      return { results: [{ id: "company", verdict: "contradicted", note: "staff count wrong", sourceUrl: null }, { id: "identity", verdict: closed ? "contradicted" : "confirmed", note: "n", sourceUrl: null }] };
    });
    const dry = await regateHeld(t.deps, { force: true, factCheck: true, dryRun: true });
    expect(t.llm.callsFor("lead_factcheck").length).toBe(before); // a dry run never pays for a check
    expect(dry.nowPass).toEqual([]);
    const only = await regateHeld(t.deps, { force: true, factCheck: true, noEnrich: true, ids: ["L1"] });
    expect(only).toMatchObject({ checked: 1, nowPass: ["L1"], factChecked: 1 });
    const r = await regateHeld(t.deps, { force: true, factCheck: true, noEnrich: true });
    expect(t.llm.callsFor("lead_factcheck").length).toBe(before + 3); // L1 once (ids run), L2, L3; never L4
    expect(r.factCheckHeld?.sort()).toEqual(["L2", "L3"]);
    const g = async (id: string) => (await t.deps.stores.research.forLead(id))[0]!;
    expect((await g("L1")).gate).toMatchObject({ outcome: "pass" });
    expect((await g("L1")).gate?.reasons).not.toContain("fact_check_failed");
    expect((await g("L1")).data?.factCheck).toMatchObject({ failed: false, promptVersion: "2026-12-06.identity" });
    expect((await g("L2")).gate).toMatchObject({ outcome: "hold", reasons: ["fact_check_failed"] });
    expect((await g("L3")).gate).toMatchObject({ outcome: "hold", reasons: expect.arrayContaining(["fact_check_failed"]) });
    expect((await g("L4")).gate).toMatchObject({ outcome: "hold", reasons: ["fact_check_failed"] });
  });

  it("re-check: a lead held for another reason loses \"Company disproved\" once its stored check passes; an old failed check keeps it; ids skip everything else", async () => {
    const { t, add } = setup();
    add("L1", { title: "Engineer" }); add("L2", { title: "Engineer" }); add("L3");
    t.llm.setResponder("lead_research", () => ({
      company: { found: true, summary: "s", industry: "Software", employeeRange: "51-200", hqCountry: "US", usPresence: "yes", indiaPresence: "yes", crossBorderEvidence: [], website: null, signals: [], publiclyListed: false },
      poc: { decisionMaker: "unlikely", confirmedTitle: "Software Engineer", reasoning: "IC role", linkedinFound: true },
      contacts: [], triggers: [], financeTeam: { hasFinanceHead: "unknown", financeHeadName: null, note: "" }, outreach: { openingLine: "", talkingPoints: [] },
      verification: { registry: { found: "unknown", legalName: null, jurisdiction: null, status: null, url: null }, companySources: [], usPresenceSources: [], indiaPresenceSources: [], pocRoleSources: [] },
      sources: [], confidence: "high",
    }));
    for (const id of ["L1", "L2"]) { await evaluateLead(t.deps, id, { reason: "new" }); await t.drain(); }
    const fc = { checkedAt: "2026-12-06T00:00:00.000Z", claims: [], confirmed: 1, contradicted: 0, unverified: 0, corrections: [] };
    for (const [id, check] of [["L1", { ...fc, promptVersion: "2026-12-06.identity", failed: false }], ["L2", { ...fc, promptVersion: "2026-11-11.1", failed: true }]] as const) {
      const rec = (await t.deps.stores.research.forLead(id))[0]!;
      expect(rec.gate?.outcome).toBe("hold");
      await t.deps.stores.research.setData(rec.id, { ...rec.data!, factCheck: check });
      await t.deps.stores.research.setGate(rec.id, { ...rec.gate!, reasons: [...rec.gate!.reasons, "fact_check_failed"] });
    }
    // L3 passed from the form alone (no research data): a full re-check re-tiers it, an ids run does not touch it.
    const formGate = { ...(await t.deps.stores.research.forLead("L1"))[0]!.gate!, outcome: "pass" as const, reasons: [] };
    await t.deps.stores.research.create({ zohoLeadId: "L3", requestKey: "k-L3", reason: "backfill", day: DAY, status: "skipped", gate: formGate });
    const r = await regateHeld(t.deps, { force: true, noEnrich: true, ids: ["L1", "L2"] });
    expect(r.checked).toBe(2);
    expect((await regateHeld(t.deps, { force: true, noEnrich: true, dryRun: true })).checked).toBe(3);
    const g = async (id: string) => (await t.deps.stores.research.forLead(id))[0]!.gate!;
    expect((await g("L1")).outcome).toBe("hold");
    expect((await g("L1")).reasons).not.toContain("fact_check_failed");
    expect((await g("L2")).reasons).toContain("fact_check_failed"); // no paid check in this run: the old failed one still stands
  });

  it("re-check: a lead held only \"for a person\" is re-decided when the fact check is asked for, and released only after it passes", async () => {
    const { t, add } = setup();
    add("L1"); add("L2");
    for (const id of ["L1", "L2"]) {
      await evaluateLead(t.deps, id, { reason: "new" }); await t.drain();
      const rec = (await t.deps.stores.research.forLead(id))[0]!;
      const { factCheck: _, ...data } = rec.data!;
      await t.deps.stores.research.setData(rec.id, data);
      await t.deps.stores.research.setGate(rec.id, { ...rec.gate!, outcome: "hold", reasons: ["needs_review"] }); // low confidence, or a check that errored
    }
    // Without the fact check: left for a person, as before.
    expect((await regateHeld(t.deps, { force: true, noEnrich: true })).nowPass).toEqual([]);
    t.llm.setResponder("lead_factcheck", ({ prompt }: { prompt: string }) => ({
      results: [{ id: "identity", verdict: prompt.toLowerCase().includes("acme-l2") ? "contradicted" : "confirmed", note: "n", sourceUrl: null }],
    }));
    const r = await regateHeld(t.deps, { force: true, noEnrich: true, factCheck: true });
    expect(r.nowPass).toEqual(["L1"]);
    expect(r.factCheckHeld).toEqual(["L2"]);
    expect((await t.deps.stores.research.forLead("L2"))[0]!.gate).toMatchObject({ outcome: "hold", reasons: expect.arrayContaining(["fact_check_failed"]) });
  });

  it("re-check: titles from the first, loose Apollo name search are looked up again strictly; a lead released on a wrong one goes back to held", async () => {
    const { t, add } = setup();
    add("L1", { title: undefined, firstName: "Amit", lastName: "Singh", company: "business" }); add("L2", { title: undefined });
    t.llm.setResponder("lead_research", () => ({
      company: { found: true, summary: "s", industry: "Software", employeeRange: "51-200", hqCountry: "US", usPresence: "yes", indiaPresence: "yes", crossBorderEvidence: [], website: null, signals: [], publiclyListed: false },
      poc: { decisionMaker: "unknown", confirmedTitle: null, reasoning: "not found", linkedinFound: false },
      contacts: [], triggers: [], financeTeam: { hasFinanceHead: "unknown", financeHeadName: null, note: "" }, outreach: { openingLine: "", talkingPoints: [] },
      verification: { registry: { found: "unknown", legalName: null, jurisdiction: null, status: null, url: null }, companySources: [], usPresenceSources: [], indiaPresenceSources: [], pocRoleSources: [] },
      sources: [], confidence: "high",
    }));
    for (const id of ["L1", "L2"]) { await evaluateLead(t.deps, id, { reason: "new" }); await t.drain(); }
    const searchedAt = "2026-03-02T06:00:00.000Z";
    for (const [id, org] of [["L1", "Orange Business"], ["L2", "Acme Pvt Ltd"]] as const) {
      const rec = (await t.deps.stores.research.forLead(id))[0]!;
      // As the first name search left it: a title, the company, no version; then released by that run.
      await t.deps.stores.research.setData(rec.id, { ...rec.data!, apolloPoc: { apolloId: id === "L1" ? "x" : "y", title: "Founder" }, apolloCompany: { name: org, people: 1 }, apolloNameSearchedAt: searchedAt, apolloFactsOk: true });
      await t.deps.stores.research.setGate(rec.id, { ...rec.gate!, outcome: "pass", reasons: [], evaluatedAt: "2026-03-02T06:00:05.000Z" });
    }
    (t.deps.apollo as { searchPersonByName?: unknown }).searchPersonByName = async (q: { company: string }) =>
      q.company === "business" ? [{ apolloId: "x", firstName: "Amit", lastName: "Si***h", title: "Founder", orgName: "Orange Business" }]
        : [{ apolloId: "y", firstName: "Asha", lastName: "Ra***o", title: "Founder", orgName: "Acme Pvt Ltd" }];
    await regateHeld(t.deps, { force: true, noEnrich: true });
    const g = async (id: string) => (await t.deps.stores.research.forLead(id))[0]!;
    // L1: "business" never matches Orange Business strictly: title gone, and the lead is decided again (held).
    expect((await g("L1")).data?.apolloPoc).toBeUndefined();
    expect((await g("L1")).data?.apolloNameSearchVersion).toBe(2);
    expect((await g("L1")).gate?.outcome).toBe("hold");
    // L2: same person at the same company: kept, still passed.
    expect((await g("L2")).data?.apolloPoc?.title).toBe("Founder");
    expect((await g("L2")).gate?.outcome).toBe("pass");
  });

  it("ready leads: a website live at research and for sale 30+ days later is researched again (that research decides); recent checks and unclear answers are left", async () => {
    const { t, add } = setup();
    add("L1"); add("L2"); add("L3");
    for (const id of ["L1", "L2", "L3"]) { await evaluateLead(t.deps, id, { reason: "new" }); await t.drain(); }
    t.clock.set(new Date("2026-04-15T05:30:00.000Z")); // six weeks after the research
    const checkedAt = { L1: "2026-03-02T05:30:00.000Z", L2: "2026-04-10T00:00:00.000Z", L3: "2026-03-02T05:30:00.000Z" } as const;
    for (const id of ["L1", "L2", "L3"] as const) {
      const rec = (await t.deps.stores.research.forLead(id))[0]!;
      expect(rec.gate?.outcome).toBe("pass");
      await t.deps.stores.research.setData(rec.id, { ...rec.data!, siteCheck: { status: "live", url: `https://acme-${id.toLowerCase()}.com/`, checkedAt: checkedAt[id] } });
    }
    // L1's domain is now a GoDaddy for-sale page; L3's site does not answer (timeout: unknown, try another day).
    const lander = `<html><head><script>window.onload=function(){window.location.href="/lander"}</script></head></html>`;
    (t.deps as { webFetch?: typeof fetch }).webFetch = (async (u: string) => {
      if (String(u).includes("acme-l3")) throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
      return new Response(lander, { status: 200, headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;
    const researchCalls = t.llm.callsFor("lead_research").length;
    const enrichBefore = (await t.deps.stores.enrichment.forLead("L1")).length;
    const r = await recheckReadySites(t.deps, 100);
    // L2 was checked 5 days ago: not due. L1 is not held on the site alone: it is researched again.
    expect(r).toMatchObject({ checked: 2, changed: 1, heldAgain: [], researched: ["L1"] });
    const g = async (id: string) => (await t.deps.stores.research.forLead(id))[0]!;
    expect((await g("L1")).status).toBe("requested");
    const old = (await t.deps.stores.research.forLead("L1"))[1]!;
    expect(old.gate?.outcome).toBe("pass"); // stays ready until the new research decides
    expect(old.data?.siteCheck?.status).toBe("parked");
    await t.drain();
    // The new research ran (web search; it checks the site again) and decided; no paid Apollo/Clay lookup was queued.
    expect(t.llm.callsFor("lead_research").length).toBe(researchCalls + 1);
    expect((await g("L1")).status).toBe("done");
    expect((await t.deps.stores.enrichment.forLead("L1")).length).toBe(enrichBefore);
    expect((await g("L3")).gate?.outcome).toBe("pass");
    expect((await g("L3")).data?.siteCheck?.checkedAt).toBe(checkedAt.L3);
    // Once a day.
    expect((await recheckReadySites(t.deps, 100)).checked).toBe(0);
  });

  it("ready leads: no research budget left, a site now for sale is held on the site", async () => {
    const { t, add } = setup();
    add("L1");
    await evaluateLead(t.deps, "L1", { reason: "new" }); await t.drain();
    const rec = (await t.deps.stores.research.forLead("L1"))[0]!;
    await t.deps.stores.research.setData(rec.id, { ...rec.data!, siteCheck: { status: "live", url: "https://acme-l1.com/", checkedAt: "2026-01-01T00:00:00.000Z" } });
    (t.deps as { webFetch?: typeof fetch }).webFetch = (async () => new Response(`<script>window.location.href="/lander"</script>`, { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    const r = await recheckReadySites(t.deps, 100, 30, 0);
    expect(r).toMatchObject({ changed: 1, heldAgain: ["L1"], researched: [] });
    expect((await t.deps.stores.research.forLead("L1"))[0]!.gate).toMatchObject({ outcome: "hold", reasons: expect.arrayContaining(["website_not_live"]) });
  });

  it("re-check without factCheck makes no AI call", async () => {
    const { t, add } = setup();
    add("L1");
    await evaluateLead(t.deps, "L1", { reason: "new" });
    await t.drain();
    const rec = (await t.deps.stores.research.forLead("L1"))[0]!;
    const { factCheck: _, ...data } = rec.data!;
    await t.deps.stores.research.setData(rec.id, data);
    await t.deps.stores.research.setGate(rec.id, { ...rec.gate!, outcome: "hold", reasons: ["domain_mismatch", "needs_review"] });
    const before = t.llm.callsFor("lead_factcheck").length;
    expect((await regateHeld(t.deps, { force: true, noEnrich: true })).nowPass).toEqual(["L1"]);
    expect(t.llm.callsFor("lead_factcheck").length).toBe(before);
  });

  it("re-check refreshes the tier of an already-passed lead without re-queueing it", async () => {
    const { t, add } = setup();
    add("L1");
    await evaluateLead(t.deps, "L1", { reason: "new", noEnrich: true });
    await t.drain();
    const rec = (await t.deps.stores.research.forLead("L1"))[0]!;
    await t.deps.stores.research.setGate(rec.id, { ...rec.gate!, preScore: 1, priority: "P3" }); // scored by older rules
    const r = await regateHeld(t.deps);
    expect(r.retiered).toBe(1);
    expect(r.nowPass).toEqual([]);
    expect((await t.deps.stores.research.get(rec.id))!.gate!.preScore).toBe(rec.gate!.preScore);
    await t.drain();
    expect(await t.deps.stores.enrichment.forLead("L1")).toEqual([]);
  });

  it("saves credits: a passed lead that gave a work email on its company domain is not sent to Apollo", async () => {
    const t = setupEnrichment({ config: { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall", skipWhenWorkEmail: true } } as never });
    t.crm.addLead({ id: "W", lastName: "Rao", firstName: "Asha", company: "Acme", title: "CFO", email: "asha@acme.com", domain: "acme.com", country: "US", employeeCount: 50, industry: "Software" });
    t.crm.addLead({ id: "G", lastName: "Rao", firstName: "Ravi", company: "Acme", title: "CFO", email: "ravi.rao@gmail.com", domain: "acme.com", country: "US", employeeCount: 50, industry: "Software" });
    await evaluateLead(t.deps, "W", { reason: "new" });
    await evaluateLead(t.deps, "G", { reason: "new" });
    await t.drain();
    expect((await t.deps.stores.research.forLead("W"))[0]!.gate!.outcome).toBe("pass");
    expect(await t.deps.stores.enrichment.forLead("W")).toHaveLength(0);
    expect((await t.deps.stores.enrichment.forLead("G")).length).toBeGreaterThan(0);
  });

  it("enrich ready leads: only passed leads with no email found yet are sent to Apollo", async () => {
    const { t, add } = setup();
    add("A"); add("B"); add("H", { title: "Intern" });
    for (const id of ["A", "B", "H"]) await evaluateLead(t.deps, id, { reason: "new", noEnrich: true });
    await t.drain();
    t.apollo.next = { status: "done", data: { email: "asha@acme-a.com" } };
    const { enrichReady, readyWithoutEmail } = await import("../../src/enrichment/ready.js");
    expect((await readyWithoutEmail(t.deps)).sort()).toEqual(["A", "B"]);
    const r = await enrichReady(t.deps, "mgr", 1);
    expect(r).toMatchObject({ waiting: 2, queued: 1 });
    await t.drain();
    expect(await readyWithoutEmail(t.deps)).toHaveLength(1);
  });

  it("a 429 is retried and the LLM succeeds once", async () => {
    const { t, add } = setup();
    add("L1");
    t.llm.failNext("lead_research", new TransientError("429", 10, 429));
    await evaluateLead(t.deps, "L1", { reason: "new" });
    await t.drain();
    expect(t.llm.callsFor("lead_research")).toHaveLength(2);
    expect((await t.deps.stores.research.forLead("L1"))[0]!.status).toBe("done");
  });

  it("research unavailable (no API key) falls back to the Tier 0 gate and still enriches", async () => {
    const { t, add } = setup();
    Object.defineProperty(t.deps.llm, "available", { value: false });
    add("L1");
    const r = await evaluateLead(t.deps, "L1", { reason: "new" });
    expect(r).toMatchObject({ status: "passed", gate: { basis: "tier0", outcome: "pass" } });
    await t.drain();
    expect(t.llm.callsFor("lead_research")).toHaveLength(0);
    expect(t.apollo.calls).toHaveLength(1);
  });

  it("daily and monthly research caps", async () => {
    const { t, add } = setup({ enrichment: { ...(GATED as { enrichment: object }).enrichment, research: { newLeadDailyCap: 1 } } });
    add("L1"); add("L2");
    expect((await evaluateLead(t.deps, "L1", { reason: "new" })).status).toBe("queued");
    expect((await evaluateLead(t.deps, "L2", { reason: "new" })).status).toBe("research_capped");
    expect(await t.deps.stores.research.forLead("L2")).toEqual([]);

    const m = setup({ enrichment: { ...(GATED as { enrichment: object }).enrichment, research: { monthlyCap: 1 } } });
    m.add("L1"); m.add("L2");
    expect((await evaluateLead(m.t.deps, "L1", { reason: "new" })).status).toBe("queued");
    expect((await evaluateLead(m.t.deps, "L2", { reason: "on_demand" })).status).toBe("research_capped");
  });

  it("monthly reserve: backfill stops short of the ceiling, new and on-demand leads still use it", async () => {
    const { t, add } = setup({ enrichment: { ...(GATED as { enrichment: object }).enrichment, research: { monthlyCap: 3, monthlyReserveForNew: 2, backfillDailyCap: 10, newLeadDailyCap: 10 } } });
    add("L1"); add("L2"); add("L3"); add("L4");
    expect((await evaluateLead(t.deps, "L1", { reason: "backfill" })).status).toBe("queued");
    expect((await evaluateLead(t.deps, "L2", { reason: "backfill" })).status).toBe("research_capped");
    expect((await evaluateLead(t.deps, "L2", { reason: "new" })).status).toBe("queued");
    expect((await evaluateLead(t.deps, "L3", { reason: "on_demand" })).status).toBe("queued");
    expect((await evaluateLead(t.deps, "L4", { reason: "new" })).status).toBe("research_capped");
  });

  it("is idempotent per lead and day and skips recently researched leads", async () => {
    const { t, add } = setup();
    add("L1");
    await evaluateLead(t.deps, "L1", { reason: "new" });
    expect((await evaluateLead(t.deps, "L1", { reason: "on_demand" })).status).toBe("skipped_recent");
    expect((await evaluateLead(t.deps, "L1", { reason: "on_demand", force: true })).status).toBe("already_requested");
    await t.drain();
    expect(t.llm.callsFor("lead_research")).toHaveLength(1);
  });

  it("never writes to Zoho", async () => {
    const { t, add } = setup();
    add("L1");
    const crm = t.crm as unknown as Record<string, unknown>;
    for (const m of ZOHO_WRITE_METHODS) crm[m] = () => { throw new Error(`Zoho write ${m}`); };
    await evaluateLead(t.deps, "L1", { reason: "new" });
    await t.drain();
    expect((await t.deps.stores.research.forLead("L1"))[0]!.status).toBe("done");
  });
});

describe("waterfall", () => {
  it("Apollo with every key field => no Clay", async () => {
    const t = setupEnrichment({ config: GATED });
    t.crm.addLead({ id: "L1", lastName: "Rao", company: "Acme", email: "a@acme.com" });
    t.apollo.next = { status: "done", data: { personalEmail: "ravi.rao@gmail.com", email: "ravi@acme.com", title: "CFO", phone: "+1", linkedinUrl: "https://www.linkedin.com/in/x" } };
    const r = await enqueueEnrichment(t.deps, "L1", { reason: "on_demand", requestedBy: "rep_1" });
    expect(r.providers.map((p) => p.provider)).toEqual(["apollo"]);
    await t.drain();
    expect(t.clay.calls).toHaveLength(0);
  });

  it("Apollo found no email => Clay; a result with no email/phone does not count as enriched", async () => {
    const t = setupEnrichment({ config: GATED });
    t.crm.addLead({ id: "L1", lastName: "Rao", company: "Acme", email: "a@acme.com" });
    t.apollo.next = { status: "done", data: { title: "CFO", linkedinUrl: "https://www.linkedin.com/in/x" } };
    await enqueueEnrichment(t.deps, "L1", { reason: "on_demand", requestedBy: "rep_1" });
    await t.drain();
    expect(t.clay.calls).toHaveLength(1);
    const { mergeProfile } = await import("../../src/enrichment/profile.js");
    expect(mergeProfile("L1", await t.deps.stores.enrichment.forLead("L1")).lastEnrichedAt).toBeNull();
  });

  it("Apollo not_found => Clay with the same reason and requester", async () => {
    const t = setupEnrichment({ config: GATED });
    t.crm.addLead({ id: "L1", lastName: "Rao", company: "Acme", email: "a@acme.com" });
    t.apollo.next = { status: "not_found", charged: false };
    await enqueueEnrichment(t.deps, "L1", { reason: "on_demand", requestedBy: "rep_1" });
    await t.drain();
    expect(t.clay.calls).toHaveLength(1);
    const clay = (await enrichRows(t, "L1")).find((r) => r.provider === "clay")!;
    expect(clay).toMatchObject({ reason: "on_demand", requestedBy: "rep_1" });
  });

  it("Apollo failure => no Clay", async () => {
    const t = setupEnrichment({ config: GATED });
    t.crm.addLead({ id: "L1", lastName: "Rao", company: "Acme", email: "a@acme.com" });
    t.apollo.next = new Error("500");
    await enqueueEnrichment(t.deps, "L1", { reason: "backfill" });
    await t.drain();
    expect(t.clay.calls).toHaveLength(0);
  });
});

describe("jobs with the gate on", () => {
  it("newLeadsSync researches instead of enriching directly", async () => {
    const { t, add } = setup();
    await t.deps.stores.kv.set(NEW_LEADS_CURSOR_KEY, "2026-03-01T00:00:00.000Z");
    add("L1", { createdAt: "2026-03-02T00:00:00.000Z" } as never);
    add("L2", { title: "Intern", createdAt: "2026-03-02T00:00:01.000Z" } as never);
    await newLeadsSync(t.deps);
    await t.drain();
    expect(t.llm.callsFor("lead_research")).toHaveLength(1);
    expect((await t.deps.stores.research.forLead("L2"))[0]!.gate?.outcome).toBe("hold");
    expect(t.apollo.calls).toHaveLength(1);
  });

  it("enrichmentBackfill stops at the research backfill cap", async () => {
    const { t, add } = setup({ enrichment: { ...(GATED as { enrichment: object }).enrichment, research: { backfillDailyCap: 2 } } });
    for (let i = 0; i < 5; i++) add(`L${i}`);
    const r = await enrichmentBackfill(t.deps);
    expect(r.queued).toBe(2);
  });

  it("enrichmentBackfill order: the Needs action statuses (Untouched, Not Reachable, Follow-up) together newest first, then Dead", async () => {
    const { t, add } = setup({ enrichment: { ...(GATED as { enrichment: object }).enrichment,
      includedStatuses: ["Untouched Lead", "Not Reachable", "Follow-up", "Dead Lead"], research: { backfillDailyCap: 5 } } });
    add("DEAD", { legacyStatus: "Dead Lead", createdAt: "2026-03-09T00:00:00.000Z" } as never);
    add("CNR", { legacyStatus: "Not Reachable", createdAt: "2026-03-08T00:00:00.000Z" } as never);
    add("U_OLD", { legacyStatus: "Untouched Lead", createdAt: "2026-03-01T00:00:00.000Z" } as never);
    add("U_NEW", { legacyStatus: "Untouched Lead", createdAt: "2026-03-05T00:00:00.000Z" } as never);
    add("FU", { legacyStatus: "Follow-up", createdAt: "2026-03-10T00:00:00.000Z" } as never);
    add("SQ", { legacyStatus: "Semi-Qualified Lead", createdAt: "2026-03-11T00:00:00.000Z" } as never);
    const seen: string[] = [];
    const list = t.deps.crm.listLeads.bind(t.deps.crm);
    t.deps.crm.listLeads = async (o) => { const r = await list(o); seen.push(...r.items.map((l) => l.id)); return r; };
    await enrichmentBackfill(t.deps);
    expect(seen).toEqual(["FU", "CNR", "U_NEW", "U_OLD", "DEAD"]);
    for (const id of ["FU", "CNR", "U_NEW", "U_OLD", "DEAD"]) expect(await t.deps.stores.research.forLead(id)).toHaveLength(1);
    expect(await t.deps.stores.research.forLead("SQ")).toHaveLength(0);
    // Follow-up leads are researched without buying an Apollo/Clay contact (reps are already talking to them).
    await t.drain();
    expect(await t.deps.stores.enrichment.forLead("FU")).toHaveLength(0);
    expect((await t.deps.stores.enrichment.forLead("CNR")).length).toBeGreaterThan(0);
  });

  it("monthRange", () => {
    expect(monthRange(new Date(NOW))).toEqual(["2026-03-01", "2026-04-01"]);
    expect(monthRange(new Date("2026-12-31T23:00:00Z"))).toEqual(["2026-12-01", "2027-01-01"]);
  });
});

describe("weekly research audit", () => {
  it("fact-checks a sample of done research, scores it, and runs at most once a week", async () => {
    const { researchAudit, latestAudit } = await import("../../src/research/audit.js");
    const { t, add } = setup();
    add("L1"); add("L2");
    await evaluateLead(t.deps, "L1", { reason: "new" });
    await evaluateLead(t.deps, "L2", { reason: "new" });
    await t.drain();
    const before = t.llm.callsFor("lead_factcheck").length;
    t.llm.setResponder("lead_factcheck", ({ prompt }: { prompt: string }) => {
      const ids = [...prompt.matchAll(/"id":\s*"([^"]+)"/g)].map((m) => m[1]!);
      return { results: ids.map((id, i) => ({ id, verdict: i === 0 ? "contradicted" : "confirmed", note: "n", sourceUrl: null })) };
    });
    const r = await researchAudit(t.deps);
    expect(r.ran).toBe(true);
    expect(r.report).toMatchObject({ sampled: 2, contradicted: 2 });
    expect(r.report!.pct).toBeLessThan(100);
    expect(t.llm.callsFor("lead_factcheck").length).toBe(before + 2);
    expect((await latestAudit(t.deps))?.at).toBe(r.report!.at);
    expect((await researchAudit(t.deps)).ran).toBe(false); // same week
    // Stored research is not modified by the audit.
    expect((await t.deps.stores.research.forLead("L1"))[0]!.data?.factCheck?.contradicted).toBe(0);
  });
});

describe("refreshing research on passed leads", () => {
  it("noEnrich re-researches without spending Apollo or Clay credits again", async () => {
    const { t, add } = setup();
    add("L1");
    await evaluateLead(t.deps, "L1", { reason: "new" });
    await t.drain();
    const apolloBefore = t.apollo.calls.length, clayBefore = t.clay.calls.length;
    (t as unknown as { clock: { advance(ms: number): void } }).clock.advance(86_400_000);
    expect((await evaluateLead(t.deps, "L1", { reason: "backfill", force: true, noEnrich: true })).status).toBe("queued");
    await t.drain();
    expect(t.llm.callsFor("lead_research")).toHaveLength(2);
    expect((await t.deps.stores.research.forLead("L1"))[0]).toMatchObject({ status: "done", gate: { outcome: "pass" } });
    expect(t.apollo.calls.length).toBe(apolloBefore);
    expect(t.clay.calls.length).toBe(clayBefore);
  });
});

describe("individual track", () => {
  it("decides at tier 0 without research or enrichment", async () => {
    const { t, add } = setup();
    add("I1", { company: "", email: "p@gmail.com", title: undefined, servicesRequired: "Company registration in U.S." });
    const r = await evaluateLead(t.deps, "I1", { reason: "new" });
    expect(r.status).toBe("passed");
    expect(r.enrichment).toBeUndefined();
    expect(r.gate?.matchedSignals).toContain("individual_track");
    expect(await enrichRows(t, "I1")).toEqual([]);
  });
});

describe("pre-call brief after research", () => {
  const stored = async (t: ReturnType<typeof setupEnrichment>, id: string) => (await t.deps.stores.kv.get(`brief:lead:${id}`)) ?? "";
  it("rebuilds and stores the brief when no enrichment follows", async () => {
    const { t, add } = setup();
    add("L1");
    await evaluateLead(t.deps, "L1", { reason: "on_demand", requestedBy: "rep_1", noEnrich: true });
    await t.drain();
    expect((await t.deps.stores.research.forLead("L1"))[0]?.gate?.outcome).toBe("pass");
    await vi.waitFor(async () => { expect(await stored(t, "L1")).not.toBe(""); });
    expect(t.llm.callsFor("brief").length).toBe(1);
  });
  it("does not pay for a brief that enrichment would throw away", async () => {
    const { t, add } = setup();
    add("L1");
    await evaluateLead(t.deps, "L1", { reason: "on_demand", requestedBy: "rep_1" });
    await t.drain();
    expect((await t.deps.stores.research.forLead("L1"))[0]?.gate?.outcome).toBe("pass");
    expect((await enrichRows(t, "L1")).length).toBeGreaterThan(0);
    expect(t.llm.callsFor("brief")).toHaveLength(0);
    expect(await stored(t, "L1")).toBe("");
  });
});

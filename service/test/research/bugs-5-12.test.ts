import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { makeTestDeps } from "../helpers/deps.js";
import { personKey } from "../../src/research/contacts.js";
import { evaluateLead, isCreditFailure } from "../../src/research/orchestrator.js";
import { enqueueEnrichment, utcDay } from "../../src/enrichment/orchestrator.js";
import { enrichmentBackfill } from "../../src/jobs/enrichment.js";
import { defaultInterval } from "../../src/jobs/scheduler.js";
import { AllKeysExhaustedError } from "../../src/adapters/llm/failover.js";
import { OverlayCrm } from "../../src/adapters/overlay/index.js";
import { mirrorList } from "../../src/services/lead-mirror.js";
const MARK = (id: string) => `research:creditretry:${id}`;

const GATED = { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall", skipWhenWorkEmail: false, includedStatuses: ["Untouched Lead"] } } as never;
const answer = () => ({
  company: { found: true, summary: "s", industry: "Software", employeeRange: "51-200", hqCountry: "US", usPresence: "yes", indiaPresence: "yes", crossBorderEvidence: [], website: null, signals: [], publiclyListed: false },
  poc: { decisionMaker: "yes", confirmedTitle: "CFO", reasoning: "r", linkedinFound: true },
  contacts: [], triggers: [], financeTeam: { hasFinanceHead: "unknown", financeHeadName: null, note: "" }, outreach: { openingLine: "", talkingPoints: [] },
  verification: { registry: { found: "unknown", legalName: null, jurisdiction: null, status: null, url: null }, companySources: [], usPresenceSources: [], indiaPresenceSources: [], pocRoleSources: [] },
  sources: [], confidence: "high",
});
const lead = (t: { crm: { addLead: (l: never) => unknown } }, id: string, over: Record<string, unknown> = {}) =>
  t.crm.addLead({ id, lastName: "Rao", firstName: "Asha", company: "Acme", title: "CFO", email: `a@acme-${id}.com`, country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1", ...over } as never);

describe("#5 personKey", () => {
  it("keeps different people apart and still joins spelling variants", () => {
    const keys = ["Rakesh Sharma", "Rajesh Shah", "Ramesh Singh"].map(personKey);
    expect(new Set(keys).size).toBe(3);
    expect(personKey("Amit Kumar")).not.toBe(personKey("Anil Kumar"));
    expect(personKey("Bharti Rao")).toBe(personKey("Bharati Rao"));
    expect(personKey("Jigisha Rao")).toBe(personKey("Jigeesha Rao"));
    expect(personKey("Anna Rao")).toBe(personKey("Ana Rao"));
  });
});

describe("#6 credit failure ignores the AI raw answer", () => {
  it("only the real error text is tested", () => {
    expect(isCreditFailure({ status: "failed", error: "failed validation | raw: {\"summary\":\"medical billing software, usage limits\"}" })).toBe(false);
    expect(isCreditFailure({ status: "failed", error: "All LLM API keys are out of credit (k)" })).toBe(true);
  });
});

describe("#7 waterfall reaches Clay for an excluded lead", () => {
  it("Apollo not_found then Clay still runs when includeExcluded was set", async () => {
    const t = setupEnrichment({ config: GATED });
    lead(t, "L1", { legacyStatus: "Dead Lead" });
    t.apollo.next = { status: "not_found", charged: false };
    const r = await enqueueEnrichment(t.deps, "L1", { reason: "on_demand", requestedBy: "m", includeExcluded: true });
    expect(r.status).toBe("queued");
    await t.drain();
    expect(t.clay.calls).toHaveLength(1);
  });
});

describe("#8 bulk research no longer forces", () => {
  it("includeExcluded alone lets an excluded lead be researched; a lead researched earlier is skipped_recent", async () => {
    const t = setupEnrichment({ config: GATED });
    t.llm.setResponder("lead_research", answer);
    lead(t, "L1", { legacyStatus: "Dead Lead" });
    expect((await evaluateLead(t.deps, "L1", { reason: "on_demand" })).status).toBe("excluded");
    expect((await evaluateLead(t.deps, "L1", { reason: "on_demand", includeExcluded: true })).status).toBe("queued");
    await t.drain();
    expect((await evaluateLead(t.deps, "L1", { reason: "on_demand", includeExcluded: true })).status).toBe("skipped_recent");
  });
});

describe("#9 research credit released when every AI key is out of credit", () => {
  it("no research credit stays used", async () => {
    const t = setupEnrichment({ config: GATED });
    lead(t, "L1");
    t.llm.failNext("lead_research", new AllKeysExhaustedError("lead_research", "anthropic-1"));
    expect((await evaluateLead(t.deps, "L1", { reason: "on_demand" })).status).toBe("queued");
    await t.drain();
    expect((await t.deps.stores.research.forLead("L1"))[0]!.status).toBe("failed");
    const used = (await t.deps.stores.enrichment.creditsUsed(utcDay(t.deps.clock.now()))).filter((u) => u.provider === "research");
    expect(used.reduce((n, u) => n + u.used, 0)).toBe(0);
  });

  it("a re-run that never reached the AI keeps the lead's one automatic re-run", async () => {
    const t = setupEnrichment({ config: GATED });
    lead(t, "L1");
    await t.deps.stores.kv.set(MARK("L1"), t.deps.clock.now().toISOString());
    t.llm.failNext("lead_research", new AllKeysExhaustedError("lead_research", "anthropic-1"));
    expect((await evaluateLead(t.deps, "L1", { reason: "backfill", retryCreditFailure: true })).status).toBe("queued");
    await t.drain();
    expect(await t.deps.stores.kv.get(MARK("L1"))).toBeFalsy();
  });
});

describe("#10 local owner reassignment drives the owner filter", () => {
  it("rep A loses the lead and rep B gets it (live path and mirror path)", async () => {
    const t = makeTestDeps();
    const crm = new OverlayCrm({ inner: t.crm, store: t.deps.stores.overlay!, clock: t.clock, ids: t.deps.ids, policy: t.config.policy });
    t.crm.addLead({ id: "L1", lastName: "Rao", company: "Acme", ownerId: "rep_a" } as never);
    t.crm.addLead({ id: "L2", lastName: "Rao", company: "Beta", ownerId: "rep_a" } as never);
    await crm.updateLead("L1", { ownerId: "rep_b" } as never);
    const ids = async (owner: string) => (await crm.listLeads({ ownerId: owner, limit: 50 })).items.map((l) => l.id);
    expect(await ids("rep_a")).toEqual(["L2"]);
    expect(await ids("rep_b")).toEqual(["L1"]);
    const all = (await t.crm.listLeads({ limit: 50 })).items;
    await t.deps.stores.leadMirror!.upsertMany(all, t.clock.now().toISOString());
    const deps = { stores: t.deps.stores, crm } as never;
    const patches = await crm.leadPatchSnapshot();
    const mids = async (owner: string) => (await mirrorList(deps, { ownerId: owner, limit: 50 }, patches)).items.map((l) => l.id);
    expect(await mids("rep_a")).toEqual(["L2"]);
    expect(await mids("rep_b")).toEqual(["L1"]);
  });
});

describe("#11 gated backfill resumes where it stopped", () => {
  it("a run starts from the saved cursor and a finished pass resets it", async () => {
    const t = setupEnrichment({ config: { enrichment: { ...(GATED as { enrichment: object }).enrichment, research: { backfillDailyCap: 10 } } } as never });
    lead(t, "L1");
    await t.deps.stores.kv.set("enrichment:backfill:cursor:v2:0", "7");
    const cursors: (string | null | undefined)[] = [];
    const list = t.deps.crm.listLeads.bind(t.deps.crm);
    t.deps.crm.listLeads = async (o) => { cursors.push(o.cursor); return list(o); };
    await enrichmentBackfill(t.deps);
    expect(cursors[0]).toBe("7");
    expect(await t.deps.stores.kv.get("enrichment:backfill:cursor:v2:0")).toBe("");
  });
});

describe("#12 research jobs stay on with no Apollo/Clay provider when the gate is on", () => {
  it("scheduler interval", () => {
    const gated = setupEnrichment({ config: GATED, enrichers: {} });
    expect(defaultInterval(gated.deps, "newLeadsSync")).toBeGreaterThan(0);
    expect(defaultInterval(gated.deps, "enrichmentBackfill")).toBeGreaterThan(0);
    const legacy = setupEnrichment({ enrichers: {} });
    expect(defaultInterval(legacy.deps, "newLeadsSync")).toBe(0);
  });
});

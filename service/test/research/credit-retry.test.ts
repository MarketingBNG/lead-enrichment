import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { researchKey } from "../../src/research/orchestrator.js";
import { aiKeyUsable, creditFailedLeadIds, retryCreditFailures } from "../../src/research/credit-retry.js";
import { utcDay } from "../../src/enrichment/orchestrator.js";

const GATED = { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall" } } as never;
const CREDIT = "All LLM API keys are out of credit (anthropic-1); cannot run \"lead_research\". Top up a key or wait for the monthly reset.";

function setup() {
  const t = setupEnrichment({ config: GATED });
  for (const id of ["L1", "L2"]) t.crm.addLead({ id, lastName: "Rao", firstName: "Asha", company: "Acme " + id, title: "Founder", email: `a@acme${id}.com`, domain: `acme${id}.com`, country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1" });
  const day = utcDay(t.deps.clock.now());
  const fail = async (lead: string, error: string, suffix = "") => {
    const { record } = await t.deps.stores.research.create({ zohoLeadId: lead, requestKey: researchKey(lead, day) + suffix, reason: "on_demand", day, status: "requested" });
    await t.deps.stores.research.complete(record.id, { status: "failed", error });
  };
  return { t, fail };
}

describe("credit-failure research re-run", () => {
  it("re-queues leads that failed for lack of credit, once each, past the on-demand cap", async () => {
    const { t, fail } = setup();
    await fail("L1", CREDIT);
    await fail("L2", "bad AI answer");
    expect(await creditFailedLeadIds(t.deps)).toEqual(["L1"]);
    const r = await retryCreditFailures(t.deps);
    expect(r.queued).toBe(1);
    expect((await t.deps.stores.research.forLead("L1", 1))[0]?.status).toBe("requested");
    expect(await creditFailedLeadIds(t.deps)).toEqual([]);
    // fails for credit again: not re-run a second time
    const rec = (await t.deps.stores.research.forLead("L1", 1))[0]!;
    await t.deps.stores.research.complete(rec.id, { status: "failed", error: CREDIT });
    expect((await retryCreditFailures(t.deps)).queued).toBe(0);
  });

  it("credit failures do not use up the daily failure limit", async () => {
    const { t, fail } = setup();
    await fail("L1", CREDIT); await fail("L1", CREDIT, ":retry1"); await fail("L1", CREDIT, ":retry2"); await fail("L1", CREDIT, ":retry3");
    expect((await retryCreditFailures(t.deps)).queued).toBe(1);
  });

  it("waits while every key is out of credit", async () => {
    const { t, fail } = setup();
    await fail("L1", CREDIT);
    (t.deps.env as { ANTHROPIC_API_KEY?: string }).ANTHROPIC_API_KEY = "k";
    await t.deps.stores.kv.set("llmkeys:month", t.deps.clock.now().toISOString().slice(0, 7));
    await t.deps.stores.kv.set("llmkeys:out:anthropic-1", t.deps.clock.now().toISOString());
    const r = await retryCreditFailures(t.deps);
    expect(r).toMatchObject({ waiting: 1, queued: 0 });
  });

  it("a key past its 24 h wait counts as usable, so the next call re-tries it (else research stays paused for good)", async () => {
    const { t } = setup();
    (t.deps.env as { ANTHROPIC_API_KEY?: string }).ANTHROPIC_API_KEY = "k";
    const ago = (h: number) => new Date(t.deps.clock.now().getTime() - h * 3_600_000).toISOString();
    await t.deps.stores.kv.set("llmkeys:out:anthropic-1", ago(1));
    expect(await aiKeyUsable(t.deps)).toBe(false);
    await t.deps.stores.kv.set("llmkeys:out:anthropic-1", ago(25));
    expect(await aiKeyUsable(t.deps)).toBe(true);
  });
});

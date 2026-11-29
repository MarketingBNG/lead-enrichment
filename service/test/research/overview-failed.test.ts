import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { evaluateLead } from "../../src/research/orchestrator.js";

describe("research overview: a failed run counts as failed, not held", () => {
  it("LLM failure (saved as failed + hold gate research_failed) -> failed 1, held 0", async () => {
    const t = setupEnrichment({ config: { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall", skipWhenWorkEmail: false } } as never });
    t.crm.addLead({ id: "L1", lastName: "Rao", firstName: "Asha", company: "Acme", title: "CFO", email: "asha@acme.com", country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1" });
    t.llm.failNext("lead_research", new Error("400 web search disabled"));
    await evaluateLead(t.deps, "L1", { reason: "on_demand" });
    await t.drain();
    const o = await t.deps.stores.research.overview("2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z", 5);
    expect(o.failed).toBe(1);
    expect(o.held).toBe(0);
  });
});

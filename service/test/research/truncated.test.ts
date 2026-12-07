import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { evaluateLead } from "../../src/research/orchestrator.js";
import { LlmTruncatedError } from "../../src/adapters/llm/truncated.js";
import { cutShortTooMany, researchAnswerCount, truncationCount, SHORTER_ANSWER_NOTE } from "../../src/research/truncation.js";

const GATED = { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall" } } as never;
const answer = () => ({
  company: { found: true, summary: "s", industry: "Software", employeeRange: "51-200", hqCountry: "US", usPresence: "yes", indiaPresence: "yes", crossBorderEvidence: [], website: null, signals: [], publiclyListed: false },
  poc: { decisionMaker: "unlikely", confirmedTitle: "Software Engineer", reasoning: "IC role", linkedinFound: true },
  contacts: [], triggers: [], financeTeam: { hasFinanceHead: "unknown", financeHeadName: null, note: "" }, outreach: { openingLine: "", talkingPoints: [] },
  verification: { registry: { found: "unknown", legalName: null, jurisdiction: null, status: null, url: null }, companySources: [], usPresenceSources: [], indiaPresenceSources: [], pocRoleSources: [] },
  sources: [], confidence: "high",
});
function setup() {
  const t = setupEnrichment({ config: GATED });
  t.crm.addLead({ id: "L1", lastName: "Rao", firstName: "Asha", company: "Acme", title: "Engineer", email: "a@acme.com", domain: "acme.com", country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1" });
  t.llm.setResponder("lead_research", answer);
  return t;
}
const cut = () => new LlmTruncatedError("lead_research: answer cut short (max_tokens)", "lead_research");

describe("research answer cut short (max_tokens)", () => {
  it("asks for 16000 tokens, retries once with a shorter-answer note, and counts the cut", async () => {
    const t = setup();
    t.llm.failNext("lead_research", cut());
    await evaluateLead(t.deps, "L1", { reason: "on_demand" });
    await t.drain();
    const calls = t.llm.callsFor("lead_research");
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.maxTokens === 16000)).toBe(true);
    expect(calls[0]!.prompt).not.toContain(SHORTER_ANSWER_NOTE);
    expect(calls[1]!.prompt).toContain(SHORTER_ANSWER_NOTE);
    expect((await t.deps.stores.research.forLead("L1"))[0]!.status).toBe("done");
    expect(await truncationCount(t.deps)).toBe(1);
  });

  it("fails (held, research_failed) if the shorter answer is also cut, and counts both", async () => {
    const t = setup();
    t.llm.failNext("lead_research", cut());
    t.llm.failNext("lead_research", cut());
    await evaluateLead(t.deps, "L1", { reason: "on_demand" });
    await t.drain();
    expect(t.llm.callsFor("lead_research")).toHaveLength(2);
    expect((await t.deps.stores.research.forLead("L1"))[0]).toMatchObject({ status: "failed", gate: { reasons: expect.arrayContaining(["research_failed"]) } });
    expect(await truncationCount(t.deps)).toBe(2);
  });

  it("does not retry or count other errors", async () => {
    const t = setup();
    t.llm.failNext("lead_research", new Error("boom"));
    await evaluateLead(t.deps, "L1", { reason: "on_demand" });
    await t.drain();
    expect(t.llm.callsFor("lead_research")).toHaveLength(1);
    expect(await truncationCount(t.deps)).toBe(0);
  });
});

describe("cut-short warning (Admin health line)", () => {
  it("warns only from 5 cut-short answers and over 1% of the week's answers", () => {
    expect(cutShortTooMany(4, 100)).toBe(false); // under the minimum
    expect(cutShortTooMany(7, 2000)).toBe(false); // 0.35%: normal (7 Dec 2026 false alarm)
    expect(cutShortTooMany(20, 2000)).toBe(false); // exactly 1%
    expect(cutShortTooMany(21, 2000)).toBe(true);
    expect(cutShortTooMany(5, 0)).toBe(true); // answers unknown: the count alone
  });
  it("counts the week's AI research answers", async () => {
    const t = setup();
    await evaluateLead(t.deps, "L1", { reason: "on_demand" });
    await t.drain();
    expect(await researchAnswerCount(t.deps)).toBe(1);
  });
});

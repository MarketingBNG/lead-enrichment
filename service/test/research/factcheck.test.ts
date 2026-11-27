import { describe, expect, it } from "vitest";
import { applyFactCheck, claimsOf, factCheck } from "../../src/research/factcheck.js";
import type { ResearchData } from "../../src/schemas/research.js";

const data: ResearchData = {
  company: { found: true, summary: "Acme makes widgets", industry: "Software", employeeRange: "51-200", hqCountry: "India", usPresence: "yes", indiaPresence: "yes", crossBorderEvidence: [], website: "acme.com", signals: [], publiclyListed: false },
  poc: { decisionMaker: "yes", confirmedTitle: "CEO", reasoning: "r", linkedinFound: true },
  triggers: [{ type: "funding", detail: "Raised $5M", date: "2026-05", sourceUrl: null }, { type: "finance_hiring", detail: "Hiring a CFO", date: null, sourceUrl: null }],
  financeTeam: { hasFinanceHead: "yes", financeHeadName: "Jane Roe", note: "" },
  verification: { registry: { found: "yes", legalName: "Acme Pvt Ltd", jurisdiction: "India", status: "Active", url: "https://x.com" }, companySources: [], usPresenceSources: [], indiaPresenceSources: [], pocRoleSources: [] },
  sources: [], confidence: "high",
};
const verdicts = (bad: string[]) => ({
  checkedAt: "", promptVersion: "", confirmed: 0, contradicted: bad.length, unverified: 0,
  claims: claimsOf(data, "John Doe").map((c) => ({ ...c, verdict: bad.includes(c.id) ? "contradicted" as const : "confirmed" as const, note: "", sourceUrl: null })),
});

describe("fact check", () => {
  it("builds one claim per checkable fact", () => {
    expect(claimsOf(data, "John Doe").map((c) => c.id)).toEqual(["company", "registry", "poc", "finance", "t0", "t1"]);
  });
  it("removes wrong triggers and finance head, keeps the rest", () => {
    const r = applyFactCheck(data, verdicts(["t0", "finance"]));
    expect(r.data.triggers?.map((t) => t.detail)).toEqual(["Hiring a CFO"]);
    expect(r.data.financeTeam).toMatchObject({ hasFinanceHead: "unknown", financeHeadName: null });
    expect(r.failed).toBe(false);
    expect(r.corrections).toHaveLength(2);
  });
  it("a wrong role resets the contact verdict; wrong registry fails the lead", () => {
    expect(applyFactCheck(data, verdicts(["poc"])).data.poc.decisionMaker).toBe("unknown");
    expect(applyFactCheck(data, verdicts(["registry"])).failed).toBe(true);
  });
  it("an unverified role is only 'likely' with no role sources, so it cannot give Tier A", () => {
    const withSrc: ResearchData = { ...data, verification: { ...data.verification!, pocRoleSources: ["https://a.com", "https://b.com"] } };
    const r = applyFactCheck(withSrc, verdicts2(withSrc, ["poc"]));
    expect(r.data.poc.decisionMaker).toBe("likely");
    expect(r.data.verification?.pocRoleSources).toEqual([]);
    expect(r.failed).toBe(false);
  });
  it("an unverified trigger is no longer a strong type; confirmed ones stay", () => {
    const r = applyFactCheck(data, verdicts2(data, ["t0"]));
    expect(r.data.triggers?.map((t) => t.type)).toEqual(["other", "finance_hiring"]);
  });
  it("retries once on an ordinary error, not on a rate limit", async () => {
    const ok = { results: [{ id: "company", verdict: "confirmed", note: "", sourceUrl: null }] };
    let calls = 0;
    const llm = { structured: async () => { if (++calls === 1) throw new Error("bad json"); return ok; } };
    const cfg = { enrichment: { research: { webSearchTool: "x", blockedDomains: [], factCheck: { maxWebSearches: 3 } } } };
    const res = await factCheck(llm as never, cfg as never, data, { company: "Acme", pocName: "John Doe" }, new Date());
    expect(calls).toBe(2);
    expect(res.result.confirmed).toBe(1);
    calls = 0;
    const limited = { structured: async () => { calls++; throw Object.assign(new Error("429"), { name: "TransientError", httpStatus: 429 }); } };
    await expect(factCheck(limited as never, cfg as never, data, { company: "Acme", pocName: "John Doe" }, new Date())).rejects.toThrow();
    expect(calls).toBe(1);
  });
});
function verdicts2(d: ResearchData, unverified: string[]) {
  return {
    checkedAt: "", promptVersion: "", confirmed: 0, contradicted: 0, unverified: unverified.length,
    claims: claimsOf(d, "John Doe").map((c) => ({ ...c, verdict: unverified.includes(c.id) ? "unverified" as const : "confirmed" as const, note: "", sourceUrl: null })),
  };
}

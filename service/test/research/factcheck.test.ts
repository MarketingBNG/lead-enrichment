import { describe, expect, it } from "vitest";
import { applyFactCheck, claimsOf } from "../../src/research/factcheck.js";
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
});

import { describe, expect, it } from "vitest";
import { researchGaps } from "../../src/research/gaps.js";
import { applyFactCheck, claimsOf } from "../../src/research/factcheck.js";
import type { ResearchRecord } from "../../src/ports/index.js";
import type { ResearchData } from "../../src/schemas/research.js";

const data = (over: Partial<ResearchData["poc"]> = {}): ResearchData => ({
  company: { found: true, summary: "Acme", industry: "Software", employeeRange: "11-50", hqCountry: "IN", usPresence: "yes", indiaPresence: "yes", crossBorderEvidence: [], website: "acme.in", signals: [], publiclyListed: false },
  poc: { decisionMaker: "yes", confirmedTitle: "CEO", reasoning: "r", linkedinFound: false, linkedinUrl: null, ...over },
  sources: [], confidence: "high",
} as unknown as ResearchData);
const rec = (id: string, d: ResearchData, at = "2026-11-10T00:00:00Z"): ResearchRecord =>
  ({ id: `r-${id}-${at}`, zohoLeadId: id, status: "done", data: d, gate: { outcome: "pass" }, completedAt: at } as unknown as ResearchRecord);

describe("researchGaps", () => {
  it("counts a missing LinkedIn across leads, once per lead (latest research wins)", () => {
    const g = researchGaps([
      rec("a", data()), rec("b", data()),
      rec("c", data(), "2026-11-01T00:00:00Z"), rec("c", data({ linkedinUrl: "https://www.linkedin.com/in/c" }), "2026-11-12T00:00:00Z"),
    ]);
    expect(g.checked).toBe(3);
    const li = g.gaps.find((x) => x.key === "linkedin")!;
    expect(li.missing).toBe(2);
    expect(li.examples).toEqual(["a", "b"]);
  });
});

describe("fact check of the LinkedIn link", () => {
  it("checks the link and removes it when contradicted", () => {
    const d = data({ linkedinUrl: "https://www.linkedin.com/in/x", linkedinFound: true });
    expect(claimsOf(d, "Jane Roe").some((c) => c.id === "linkedin")).toBe(true);
    const out = applyFactCheck(d, { claims: [{ id: "linkedin", verdict: "contradicted" }] } as never);
    expect(out.data.poc.linkedinUrl).toBeNull();
    expect(out.failed).toBe(false);
  });
});

import { outdatedRoleUnknown } from "../../src/research/gaps.js";
describe("outdatedRoleUnknown", () => {
  it("picks held leads whose only problem is an unknown role, researched with an older prompt", () => {
    const rec = (id: string, over: Record<string, unknown>) => ({ id, zohoLeadId: id, status: "done", completedAt: "2026-11-10T00:00:00Z", requestedAt: "2026-11-10T00:00:00Z",
      promptVersion: "old", data: { company: { found: true } }, gate: { outcome: "hold", reasons: ["dm_unknown"] }, ...over }) as never;
    expect(outdatedRoleUnknown([
      rec("A", {}),
      rec("B", { data: { company: { found: false } } }),
      rec("C", { gate: { outcome: "hold", reasons: ["not_decision_maker"] } }),
      rec("D", { gate: { outcome: "pass", reasons: [] } }),
    ])).toEqual(["A"]);
  });
});

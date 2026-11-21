import { describe, expect, it } from "vitest";
import { unquoteStrings } from "../../src/adapters/llm/anthropic.js";
import { applyTwoSourceRule, independentSites, siteOf } from "../../src/research/verify.js";
import { decideGate, triage } from "../../src/core/gate.js";
import { ResearchLlmOutput, type ResearchLlmData } from "../../src/schemas/research.js";
import { loadAppConfig } from "../../src/config/load.js";

function out(over: Partial<ResearchLlmData["verification"]> = {}, confidence: ResearchLlmData["confidence"] = "high"): ResearchLlmData {
  return ResearchLlmOutput.parse({
    company: { found: true, summary: "s", industry: "Software", employeeRange: "51-200", hqCountry: "India", usPresence: "yes", indiaPresence: "yes", crossBorderEvidence: [], website: null, signals: [], publiclyListed: false },
    poc: { decisionMaker: "yes", confirmedTitle: "CEO", reasoning: "r", linkedinFound: true },
    contacts: [], triggers: [], financeTeam: { hasFinanceHead: "unknown", financeHeadName: null, note: "" }, outreach: { openingLine: "", talkingPoints: [] },
    verification: { registry: { found: "unknown", legalName: null, jurisdiction: null, status: null, url: null }, companySources: [], usPresenceSources: [], indiaPresenceSources: [], pocRoleSources: [], ...over },
    sources: [], confidence,
  });
}

describe("two-source rule", () => {
  it("strips quotes the model wraps around short values", () => {
    expect(unquoteStrings({ confidence: '"low"', summary: '"Acme" builds tools, says "CEO"', list: ["'yes'"] }))
      .toEqual({ confidence: "low", summary: '"Acme" builds tools, says "CEO"', list: ["yes"] });
  });

  it("turns a section sent as JSON text back into an object (no paid retry)", () => {
    expect(unquoteStrings({ verification: '{"facts":[],"note":"\\"ok\\""}', sources: '[{"url":"https://a.com"}]', summary: "{not json}" }))
      .toEqual({ verification: { facts: [], note: "ok" }, sources: [{ url: "https://a.com" }], summary: "{not json}" });
  });

  it("groups subdomains and two-part suffixes into one site", () => {
    expect(siteOf("https://in.linkedin.com/in/x")).toBe("linkedin.com");
    expect(siteOf("www.acme.co.in/about")).toBe("acme.co.in");
    expect(independentSites(["https://acme.com/a", "https://www.acme.com/b", "https://blog.acme.com"])).toBe(1);
    expect(independentSites(["https://acme.com", "https://linkedin.com/company/acme", "not a url"])).toBe(2);
  });

  it("downgrades single-source yes to likely and caps confidence at low", () => {
    const r = applyTwoSourceRule(out({ usPresenceSources: ["https://acme.com"], pocRoleSources: ["https://acme.com/team", "https://www.acme.com/about"] }));
    expect(r.company.usPresence).toBe("likely");
    expect(r.poc.decisionMaker).toBe("likely");
    expect(r.check.downgraded).toEqual(["usPresence", "indiaPresence", "pocRole"]);
    expect(r.confidence).toBe("low");
    expect(r.check.aiConfidence).toBe("high");
  });

  it("keeps verified facts; registry alone verifies the company", () => {
    const r = applyTwoSourceRule(out({
      registry: { found: "yes", legalName: "Acme Pvt Ltd", jurisdiction: "India", status: "active", url: "https://www.zaubacorp.com/acme" },
      usPresenceSources: ["https://acme.com/contact", "https://opencorporates.com/x"], pocRoleSources: ["https://acme.com/team", "https://linkedin.com/in/x"],
    }));
    expect(r.company.usPresence).toBe("yes");
    expect(r.poc.decisionMaker).toBe("yes");
    expect(r.check.verified).toEqual(["company", "usPresence", "pocRole"]);
    expect(r.check.registry).toBe(true);
    expect(r.confidence).toBe("high");
  });

  it("never raises the AI's own confidence", () => {
    const r = applyTwoSourceRule(out({ companySources: ["https://a.com", "https://b.com"], pocRoleSources: ["https://a.com", "https://b.com"] }, "medium"));
    expect(r.confidence).toBe("medium");
  });

  it("gate holds a company the registry shows as struck off", () => {
    const cfg = loadAppConfig("../config");
    const lead = { id: "L1", company: "Acme", firstName: "A", lastName: "B", title: "CEO", email: "a@acme.com", website: "acme.com", country: "US" } as never;
    const reg = (status: string) => applyTwoSourceRule(out({
      registry: { found: "yes", legalName: "Acme Pvt Ltd", jurisdiction: "India", status, url: "https://www.zaubacorp.com/acme" },
      pocRoleSources: ["https://a.com", "https://b.com"],
    }));
    expect(decideGate({ lead, tier0: triage(lead, cfg), research: reg("Strike Off"), cfg, now: new Date() }).reasons).toContain("company_inactive");
    expect(decideGate({ lead, tier0: triage(lead, cfg), research: reg("Active"), cfg, now: new Date() }).reasons).not.toContain("company_inactive");
  });

  it("gate holds a would-pass lead with low-confidence research as needs_review", () => {
    const cfg = loadAppConfig("../config");
    const lead = { id: "L1", company: "Acme", firstName: "A", lastName: "B", title: "CEO", email: "a@acme.com", website: "acme.com", country: "US" } as never;
    const tier0 = triage(lead, cfg);
    const low = applyTwoSourceRule(out());
    expect(decideGate({ lead, tier0, research: low, cfg, now: new Date() }).reasons).toContain("needs_review");
    const ok = applyTwoSourceRule(out({ companySources: ["https://a.com", "https://b.com"], pocRoleSources: ["https://a.com", "https://b.com"] }));
    const g = decideGate({ lead, tier0, research: ok, cfg, now: new Date() });
    expect(g.reasons).not.toContain("needs_review");
  });
});

/**
 * freshTriggersOnly (9 Dec 2026): old news is not a buying reason. Research had no idea of today's date, so funding from 2021 or a
 * director appointed in 2024 counted as "new funding" / "finance leadership change" for Tier A.
 */
import { describe, expect, it } from "vitest";
import { loadAppConfig } from "../../src/config/load.js";
import { decideGate, triage, triggerAgeMonths } from "../../src/core/gate.js";
import { buildResearchPrompt } from "../../src/adapters/llm/prompts.js";
import { buildFactCheckPrompt } from "../../src/research/factcheck.js";
import type { ResearchData } from "../../src/schemas/research.js";
import type { AppConfig } from "../../src/config/schema.js";
import { CONFIG_DIR } from "../helpers/deps.js";
import { lead } from "./fixtures.js";

const loaded = loadAppConfig(CONFIG_DIR);
const now = new Date("2026-12-09T10:00:00Z");
const withFresh = (on: boolean): AppConfig => ({ ...loaded, enrichment: { ...loaded.enrichment, gate: { ...loaded.enrichment.gate, freshTriggersOnly: on } } });
type Trigger = NonNullable<ResearchData["triggers"]>[number];
const trig = (type: Trigger["type"], date: string | null, detail = "Opening a US office"): Trigger => ({ type, detail, date, sourceUrl: "https://acme.com/news" });

function research(triggers: Trigger[]): ResearchData {
  return {
    company: { found: true, summary: "Acme makes accounting software for SMEs.", industry: "Software", employeeRange: "51-200", hqCountry: "US",
      usPresence: "yes", indiaPresence: "yes", crossBorderEvidence: [], website: "acme.com", signals: [], publiclyListed: false },
    poc: { decisionMaker: "yes", confirmedTitle: "CEO", reasoning: "r", linkedinFound: false },
    sources: [{ url: "https://acme.com/about", note: "about page" }], confidence: "high",
    siteCheck: { status: "live", url: "https://acme.com", checkedAt: now.toISOString() },
    verification: { registry: { found: "yes", legalName: "Acme Inc", jurisdiction: "Delaware", status: "Active", url: "https://x.gov/acme" },
      companySources: [], usPresenceSources: [], indiaPresenceSources: [], pocRoleSources: ["https://acme.com/team", "https://linkedin.com/in/a"] } as never,
    triggers,
  };
}
const boss = lead({ title: "CEO", email: "ceo.name@acme.com", phone: "+14155550100", country: "US", employeeCount: 50, industry: "Software" });
const decide = (r: ResearchData, on: boolean) => decideGate({ lead: boss, tier0: triage(boss, withFresh(on)), research: r, cfg: withFresh(on), now });

describe("triggerAgeMonths", () => {
  it("counts months from the trigger's month (a year alone is read as its December) to now", () => {
    expect(triggerAgeMonths("2025-12", now)).toBe(12);
    expect(triggerAgeMonths("2025-11", now)).toBe(13);
    expect(triggerAgeMonths("2024", now)).toBe(24);
    expect(triggerAgeMonths("2026-12-01", now)).toBe(0);
    expect(triggerAgeMonths(null, now)).toBeUndefined();
    expect(triggerAgeMonths("recently", now)).toBeUndefined();
  });
});

describe("freshTriggersOnly", () => {
  it("off by default in the schema", () => {
    expect(withFresh(false).enrichment.gate.freshTriggersOnly).toBe(false);
  });
  it("old news is no Tier A reason and adds no points; news from the last 12 months still is", () => {
    const old = research([trig("us_expansion", "2023-04")]);
    expect(decide(old, false).tierReason).toContain("US expansion");
    const on = decide(old, true);
    expect(on.tierReason).not.toContain("US expansion");
    // Points come from the same list as the trigger signals: an old trigger is in neither.
    expect(decide(old, false).matchedSignals).toContain("trigger:us_expansion");
    expect(on.matchedSignals).not.toContain("trigger:us_expansion");
    expect(decide(research([trig("us_expansion", "2026-06")]), true).tierReason).toContain("US expansion");
    expect(decide(research([trig("funding", "2025-12", "Raised a seed round")]), true).tierReason).toContain("new funding");
  });
  it("an undated trigger still counts: it cannot be shown to be old (older research left website facts undated)", () => {
    const r = research([trig("us_expansion", null, "Contact page lists a New York office with a US phone number")]);
    expect(decide(r, true).tierReason).toContain("US expansion");
    expect(decide(r, true).matchedSignals).toContain("trigger:us_expansion");
  });
  it("a US trigger that says there is no US link counts for nothing", () => {
    for (const detail of [
      "Hiring a Senior ServiceNow Developer in Bengaluru (role is India-based, not US; listed as a 5-month-old post).",
      "No US-based roles found. Recent hiring posts are for India-based roles only",
      "No US-based role or US expansion found; only an HR Executive post in Valsad",
      "Not applicable: no US expansion found.",
      "Hiring for a delivery team, not in the U.S.",
    ]) {
      const r = research([trig("us_hiring", "2026-11", detail), trig("us_expansion", null, detail)]);
      expect(decide(r, false).tierReason, detail).toContain("US");
      expect(decide(r, true).tierReason, detail).not.toMatch(/US expansion|hiring in the US/);
    }
    // "US" inside other words, or a real US fact, is not a denial.
    for (const detail of [
      "Opened a US office; no USD pricing yet",
      "Careers page lists a New York office alongside Singapore, Dubai and London offices; no US entity record found",
      "MD's LinkedIn post says GWRK Energy LLC, Ohio, USA is 'officially coming'; no US entity record found yet",
      "Delaware parent; the Indian arm is not a US entity",
    ])
      expect(decide(research([trig("us_expansion", null, detail)]), true).tierReason, detail).toContain("US expansion");
  });
  it("a finance leadership change needs a finance role: a new board director is not one", () => {
    expect(decide(research([trig("leadership_change", "2026-10", "Additional director Ashok Kumar appointed to the board")]), true).tierReason).not.toContain("finance leadership change");
    expect(decide(research([trig("leadership_change", "2026-10", "Appointed a new CFO, Ravi Shah")]), true).tierReason).toContain("finance leadership change");
    expect(decide(research([trig("finance_hiring", "2026-11", "Hiring a Chartered Accountant")]), true).tierReason).toContain("finance leadership change");
  });
  it("a trigger whose own text says it is not one counts for nothing", () => {
    const r = research([trig("us_expansion", "2026-11", "Not a US expansion; LinkedIn post announces expansion across South India")]);
    expect(decide(r, false).tierReason).toContain("US expansion");
    expect(decide(r, true).tierReason).not.toContain("US expansion");
    expect(decide(r, true).matchedSignals).not.toContain("trigger:us_expansion");
  });
  it("never releases: the points of dropped triggers still send an unknown role to a person", () => {
    const stale = [trig("us_expansion", "2022-01"), trig("us_hiring", "2022-02", "Hiring in Dallas"), trig("funding", "2021-05", "Seed round"),
      trig("finance_hiring", "2022-03", "Hiring an accountant")];
    const r = { ...research(stale), poc: { decisionMaker: "unknown" as const, confirmedTitle: null, reasoning: "r", linkedinFound: false }, verification: undefined };
    const contact = lead({ title: "", email: "info@acme.com", phone: "+919800000000", country: "IN", employeeCount: 8, industry: "Retail" });
    const run = (on: boolean, at: number) => {
      const cfg = withFresh(on);
      const c: AppConfig = { ...cfg, enrichment: { ...cfg.enrichment, gate: { ...cfg.enrichment.gate, reviewUnknownRoleAtScore: at, strongCompanyFindDm: false } } };
      return decideGate({ lead: contact, tier0: triage(contact, c), research: r, cfg: c, now });
    };
    const off = run(false, 1);
    expect(off.dm).toBe("unknown");
    expect(run(true, 1).preScore!).toBeLessThan(off.preScore!); // the old triggers' points are gone...
    const atOld = run(false, off.preScore!);
    expect(atOld.reasons).toEqual(expect.arrayContaining(["dm_unknown", "needs_review"]));
    expect(run(true, off.preScore!).reasons).toEqual(expect.arrayContaining(["dm_unknown", "needs_review"])); // ...but the lead still goes to a person
  });
  it("an old or denied US trigger is no US link either", () => {
    const r = { ...research([trig("us_expansion", "2022-01")]), company: { ...research([]).company, usPresence: "unknown" as const } };
    const contact = lead({ title: "CEO", email: "ceo.name@acme.com", phone: "+919800000000", country: "IN", employeeCount: 50, industry: "Software" });
    const run = (on: boolean) => {
      const cfg = withFresh(on);
      const c: AppConfig = { ...cfg, enrichment: { ...cfg.enrichment, gate: { ...cfg.enrichment.gate, requireUsLink: true } } };
      return decideGate({ lead: contact, tier0: triage(contact, c), research: r, cfg: c, now });
    };
    expect(run(false).reasons).not.toContain("no_us_link");
    expect(run(true).reasons).toContain("no_us_link");
  });
  it("a compliance gap stands until fixed, whatever its date", () => {
    const r = research([trig("compliance_gap", "2023-03", "Last balance sheet filed for 31 Mar 2023; returns overdue since")]);
    expect(decide(r, true).tierReason).toContain("compliance gap");
  });
});

describe("prompts know today's date", () => {
  it("research: today, a 12-month window for triggers and news, and no form-based triggers", () => {
    const { system } = buildResearchPrompt({ company: { name: "Acme" }, poc: { name: "A B" }, industryOptions: ["Other"], maxSearches: 3, today: "2026-12-09" });
    expect(system).toContain("Today is 2026-12-09");
    expect(system).toContain("ONLY events from 2025-12 or later");
    expect(system).toContain("dated 2026-12");
    expect(system).toContain("The lead_form is never a source for a trigger");
  });
  it("fact check: old triggers are contradicted as out of date", () => {
    const { system } = buildFactCheckPrompt("Acme", "acme.com", [], 3, "2026-12-09");
    expect(system).toContain("Today is 2026-12-09");
    expect(system).toContain("before 2025-12");
    expect(buildFactCheckPrompt("Acme", "acme.com", [], 3).system).not.toContain("Today is");
  });
});

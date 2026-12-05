import { describe, expect, it } from "vitest";
import { repairResearchOutput } from "../../src/research/repair.js";
import { ResearchLlmOutput, type ResearchLlmData } from "../../src/schemas/research.js";
import { setupEnrichment } from "../enrichment/helpers.js";
import { collectBatch, submitHeldBatch, type BatchesClient } from "../../src/research/batch.js";
import { triage, decideGate } from "../../src/core/gate.js";

const good = (): ResearchLlmData => ({
  company: { found: true, summary: "Acme makes tools.", industry: "Manufacturing", employeeRange: "11-50", hqCountry: "US", usPresence: "yes", indiaPresence: "no",
    crossBorderEvidence: [], website: "https://acme.com", signals: ["Hiring"], publiclyListed: false, identityMatch: "match" },
  poc: { decisionMaker: "yes", confirmedTitle: "CEO", reasoning: "Listed as CEO on the site.", linkedinFound: true, linkedinUrl: "https://www.linkedin.com/in/asha-rao" },
  contacts: [],
  details: { foundedYear: "2015", hqAddress: "1 Main St, Austin", businessStage: "operating" },
  triggers: [],
  financeTeam: { hasFinanceHead: "no", financeHeadName: null, note: "No finance lead found." },
  outreach: { openingLine: "Hello", talkingPoints: ["Growth"], discoveryQuestions: [] },
  verification: { registry: { found: "yes", legalName: "Acme Inc", jurisdiction: "Delaware", status: "Active", url: null }, companySources: ["https://acme.com"], usPresenceSources: [], indiaPresenceSources: [], pocRoleSources: [] },
  sources: [{ url: "https://acme.com", note: "site" }],
  confidence: "medium",
});
/** The input must be one the app rejects today; returns the repair. */
const fix = (raw: unknown) => { expect(ResearchLlmOutput.safeParse(raw).success).toBe(false); return repairResearchOutput(raw); };

describe("repairResearchOutput (structure only)", () => {
  it("leaves the facts of a valid answer unchanged", () => {
    expect(repairResearchOutput(good())!.output).toEqual(good());
  });

  it("lifts the whole answer out of a wrapping company", () => {
    const g = good();
    const { company, ...rest } = g;
    expect(fix({ company: { company, ...rest } })!.output).toEqual(g);
  });

  it("lifts company and details fields that sit beside a nested company", () => {
    const g = good();
    const { found, summary, ...inner } = g.company;
    const { details, ...rest } = g;
    const r = fix({ ...rest, company: { company: inner, found, summary, foundedYear: "2015", hqAddress: "1 Main St, Austin", businessStage: "operating" } })!;
    expect(r.output).toEqual({ ...rest, details });
  });

  it("lifts details (object or single fields) left inside company", () => {
    const g = good();
    const { details, ...rest } = g;
    const { linkedinFound: _f, ...poc } = g.poc; // something invalid, so the answer needs a repair at all
    expect(fix({ ...rest, poc, company: { ...g.company, details } })!.output).toEqual(g);
    expect(fix({ ...rest, poc, company: { ...g.company, ...details } })!.output).toEqual(g);
  });

  it("reads a section sent as JSON text that runs on into the next sections", () => {
    const g = good();
    const { verification, sources, confidence: _c, ...rest } = g;
    const text = `${JSON.stringify(verification)}, "sources": ${JSON.stringify(sources)}, "confidence": "medium"}`;
    expect(fix({ ...rest, verification: text })!.output).toEqual(g);
  });

  it("maps a size written as another range to the bucket that holds it, and reads keys with spaces", () => {
    const g = good();
    const { employeeRange: _e, ...company } = g.company;
    expect(fix({ ...g, company: { ...company, "employee Range": "10-50" } })!.output.company.employeeRange).toBe("11-50");
    expect(fix({ ...g, company: { ...company, employeeRange: "5,001 to 10,000" } })!.output.company.employeeRange).toBe("5000+");
    expect(fix({ ...g, company: { ...company, employeeRange: "a few" } })).toBeNull();
  });

  it("sets linkedinFound from the profile link when the flag is missing", () => {
    const g = good();
    const { linkedinFound: _f, linkedinUrl: _u, ...poc } = g.poc;
    expect(fix({ ...g, poc: { ...poc, linkedinUrl: "https://linkedin.com/in/asha" } })!.output.poc.linkedinFound).toBe(true);
    expect(fix({ ...g, poc })!.output.poc.linkedinFound).toBe(false);
    expect(fix({ ...g, poc: { ...poc, linkedinUrl: "https://linkedin.com/company/acme" } })!.output.poc.linkedinFound).toBe(false);
    const beside = fix({ ...g, poc, poc_linkedin: "https://linkedin.com/in/asha" })!.output.poc;
    expect(beside).toMatchObject({ linkedinFound: true, linkedinUrl: "https://linkedin.com/in/asha" });
  });

  it("counts only a personal profile on linkedin.com as found, and never contradicts a stated 'not found'", () => {
    const g = good();
    const { linkedinFound: _f, linkedinUrl: _u, ...poc } = g.poc;
    for (const url of ["https://evillinkedin.com/in/x", "https://www.linkedin.com/company/acme?next=linkedin.com/in/", "https://example.com/linkedin.com/in/x"]) {
      expect(fix({ ...g, poc: { ...poc, linkedinUrl: url } })!.output.poc.linkedinFound).toBe(false);
      expect(fix({ ...g, poc, poc_linkedin: url })!.output.poc).toMatchObject({ linkedinFound: false });
    }
    for (const url of ["linkedin.com/in/asha", "https://in.linkedin.com/in/asha-rao/", "http://www.linkedin.com/in/asha"]) expect(fix({ ...g, poc: { ...poc, linkedinUrl: url } })!.output.poc.linkedinFound).toBe(true);
    const { employeeRange: _e, ...company } = g.company;
    const said = fix({ ...g, company: { ...company, employeeRange: "10-50" }, poc: { ...poc, linkedinFound: false, linkedinUrl: null }, poc_linkedin: "https://linkedin.com/in/asha" })!.output.poc;
    expect(said).toMatchObject({ linkedinFound: false, linkedinUrl: null });
  });

  it("merges details left inside company into an existing details section without overwriting it", () => {
    const g = good();
    const { linkedinFound: _f, ...poc } = g.poc;
    expect(fix({ ...g, poc, details: {}, company: { ...g.company, details: { foundedYear: "1999" } } })!.output.details).toEqual({ foundedYear: "1999" });
    expect(fix({ ...g, poc, details: { foundedYear: "2015" }, company: { ...g.company, details: { foundedYear: "1999", funding: "Seed" }, hqAddress: "2 Side St" } })!.output.details)
      .toEqual({ foundedYear: "2015", funding: "Seed", hqAddress: "2 Side St" });
    expect(fix({ ...g, poc, details: "see company", company: { ...g.company, foundedYear: "1999" } })).toBeNull();
  });

  it("does not change the answer it is given, and a correctly written key wins over one with spaces", () => {
    const g = good();
    const { company, ...rest } = g;
    const raw = { company: { company, ...rest } };
    const before = JSON.stringify(raw);
    repairResearchOutput(raw);
    expect(JSON.stringify(raw)).toBe(before);
    const { linkedinFound: _f, ...poc } = g.poc;
    expect(fix({ ...g, poc, company: { "employee Range": "1-10", ...g.company } })!.output.company.employeeRange).toBe("11-50");
    expect(fix({ ...g, poc, company: { ...g.company, "employee Range": "1-10" } })!.output.company.employeeRange).toBe("11-50");
    expect(fix({ ...g, company: { ...company, employeeRange: "200-201" } })).toBeNull();
    expect(fix(JSON.parse(`{"__proto__":{"x":1},"company":"{}"}`))).toBeNull();
    expect(({} as { x?: number }).x).toBeUndefined();
  });

  it("cuts text that is too long along with another repair", () => {
    const g = good();
    const { linkedinFound: _f, ...poc } = g.poc;
    const r = fix({ ...g, poc, company: { ...g.company, summary: "x".repeat(900) } })!;
    expect(r.output.company.summary).toHaveLength(600);
  });

  it("never fills in a missing section or a wrong value", () => {
    const g = good();
    const { financeTeam: _ft, ...noFinance } = g;
    expect(fix(noFinance)).toBeNull();
    const { sources: _s, ...noSources } = g;
    expect(fix(noSources)).toBeNull();
    expect(fix({ ...g, confidence: "very high" })).toBeNull();
    expect(fix({ ...g, company: { ...g.company, found: "maybe" } })).toBeNull();
    for (const junk of [null, undefined, "text", 5, [], {}]) expect(repairResearchOutput(junk)).toBeNull();
  });
});

describe("batch import repairs a mis-shaped answer", () => {
  it("imports an answer nested in company instead of failing it; an incomplete answer still fails", async () => {
    const t = setupEnrichment({});
    for (const id of ["R1", "R2"]) {
      t.crm.addLead({ id, firstName: "Asha", lastName: "Rao", title: "CEO", company: "Acme", email: `asha@acme${id}.com`, country: "US" } as never);
      const lead = (await t.deps.crm.getLead(id))!;
      const gate = { ...decideGate({ lead, tier0: triage(lead, t.deps.config), cfg: t.deps.config, now: new Date() }), outcome: "hold" as const, reasons: ["insufficient_data"] };
      await t.deps.stores.research.create({ zohoLeadId: id, requestKey: `k-${id}`, reason: "backfill", day: "2026-11-20", status: "skipped", gate });
    }
    const answer = await t.llm.structured({ task: "lead_research", system: "s", prompt: "Company: Acme\nPOC: Asha Rao, CEO", schema: ResearchLlmOutput });
    const { company, ...rest } = answer;
    const { financeTeam: _ft, ...incomplete } = answer;
    const item = (id: string, input: unknown) => ({ custom_id: id, result: { type: "succeeded", message: { content: [{ type: "tool_use", name: "submit_output", input }] } } });
    const fake: BatchesClient = {
      async create() { return { id: "msgbatch_r" }; },
      async retrieve(id) { return { id, processing_status: "ended" }; },
      async results() { return (async function* () { yield item("R1", { company: { company, ...rest } }); yield item("R2", incomplete); })(); },
    };
    (t.deps as { batches?: BatchesClient }).batches = fake;
    (t.deps.env as Record<string, unknown>).ANTHROPIC_API_KEY = "test";
    expect((await submitHeldBatch(t.deps, 10)).submitted).toBe(2);
    const calls = t.llm.calls.length;
    expect(await collectBatch(t.deps)).toMatchObject({ status: "imported", imported: 1, failed: 1 });
    expect(t.llm.calls.length).toBe(calls);
    const r1 = (await t.deps.stores.research.forLead("R1"))[0]!;
    expect(r1.status).toBe("done");
    expect((r1.data as { company: { summary: string } }).company.summary).toBe(answer.company.summary);
    const r2 = (await t.deps.stores.research.forLead("R2"))[0]!;
    expect(r2.status).toBe("failed");
    expect(r2.error).toContain("imported research invalid");
  });
});

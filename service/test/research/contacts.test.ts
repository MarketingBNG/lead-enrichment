import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { evaluateLead } from "../../src/research/orchestrator.js";
import { mergeDecisionMakers, personKey, revealContact, revealedContacts } from "../../src/research/contacts.js";
import type { ApolloPersonHit, ApolloRevealed } from "../../src/ports/index.js";

const GATED = { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall" } } as never;

function setup() {
  const t = setupEnrichment({ config: GATED });
  t.crm.addLead({ id: "L1", lastName: "Rao", firstName: "Asha", company: "Acme", title: "Engineer", email: "asha@acme.com", country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1" });
  const searches: unknown[] = [];
  const reveals: unknown[] = [];
  let hits: ApolloPersonHit[] = [{ apolloId: "ap1", firstName: "Demo", lastName: "F***r", title: "Founder & CEO", hasEmail: true }, { apolloId: "ap2", firstName: "Ravi", lastName: "K", title: "Director Finance" }, { apolloId: "ap3", firstName: "Asha", lastName: "R***o", title: "Accountant" }];
  let revealed: ApolloRevealed | null = { apolloId: "ap2", name: "Ravi Kumar", title: "Director Finance", email: "ravi@acme.com" };
  Object.assign(t.deps.apollo, {
    searchPeople: async (q: unknown) => { searches.push(q); return hits; },
    revealPerson: async (q: unknown) => { reveals.push(q); return revealed; },
  });
  return { t, searches, reveals, setHits: (h: ApolloPersonHit[]) => { hits = h; }, setRevealed: (r: ApolloRevealed | null) => { revealed = r; } };
}

describe("decision makers", () => {
  it("personKey matches Apollo masked last names", () => {
    expect(personKey("Bharati Pi***e")).toBe(personKey("Bharati Pinge"));
    expect(personKey("Bharati Pinge")).not.toBe(personKey("Bharati Kumar"));
    expect(personKey("Bharti Vasant Pise")).toBe(personKey("Bharati Pi***e"));
    expect(personKey("Ravi Rao")).not.toBe(personKey("Rohan Rao"));
  });

  it("finds the lead's own contact among Apollo hits even with a masked surname", async () => {
    const { findPocHit } = await import("../../src/research/contacts.js");
    expect(findPocHit([{ apolloId: "x", firstName: "Bharati", lastName: "Pi***e", title: "Director" }], "Bharati Pinge")?.apolloId).toBe("x");
    expect(findPocHit([{ apolloId: "x", firstName: "Ravi", lastName: "Rao" }], "Asha Rao")).toBeUndefined();
  });

  it("saves the Apollo credit when we already have the personal email and Apollo's free search has no work email", async () => {
    const { t, setHits } = setup();
    t.crm.addLead({ id: "P1", lastName: "Shah", firstName: "Dev", company: "Acme", title: "Founder", email: "dev.shah@gmail.com", domain: "acme.com", country: "US", employeeCount: 50, industry: "Software" });
    t.crm.addLead({ id: "P2", lastName: "Shah", firstName: "Dev", company: "Acme", title: "Founder", email: "dev.shah@gmail.com", domain: "acme.com", country: "US", employeeCount: 50, industry: "Software" });
    setHits([{ apolloId: "d1", firstName: "Dev", lastName: "S***h", title: "Founder", hasEmail: false }]);
    await evaluateLead(t.deps, "P1", { reason: "new" });
    await t.drain();
    const rec = (await t.deps.stores.research.forLead("P1"))[0]!;
    expect(rec.data?.apolloPoc).toMatchObject({ apolloId: "d1", hasEmail: false });
    expect(rec.gate?.outcome).toBe("pass");
    expect(await t.deps.stores.enrichment.forLead("P1")).toHaveLength(0);
    setHits([{ apolloId: "d1", firstName: "Dev", lastName: "S***h", title: "Founder", hasEmail: true }]);
    await evaluateLead(t.deps, "P2", { reason: "new" });
    await t.drain();
    expect((await t.deps.stores.enrichment.forLead("P2")).length).toBeGreaterThan(0);
  });

  it("merges web + Apollo, drops the POC, ranks decision makers first", () => {
    const cfg = setup().t.deps.config.icp.decisionMaker;
    const out = mergeDecisionMakers(
      [{ name: "Demo Founder", title: "Founder", linkedinUrl: null, decisionMaker: "yes", evidence: "team page", sourceUrl: null }],
      [{ apolloId: "a", firstName: "Demo", lastName: "F***r", title: "CEO" }, { apolloId: "b", firstName: "Sam", lastName: "T", title: "Sales Executive" }, { apolloId: "c", firstName: "Asha", lastName: "R", title: "Accountant" }],
      "Asha Rao", cfg);
    expect(out.map((c) => [c.name, c.source, c.decisionMaker])).toEqual([["Demo Founder", "both", "yes"], ["Sam T", "apollo", "unlikely"]]);
    expect(out[0]!.apolloId).toBe("a");
  });

  it("research stores merged decision makers using the free Apollo search", async () => {
    const { t, searches } = setup();
    await evaluateLead(t.deps, "L1", { reason: "on_demand", requestedBy: "rep_1", noEnrich: true });
    await t.drain();
    const rec = (await t.deps.stores.research.forLead("L1"))[0]!;
    expect(searches).toEqual([expect.objectContaining({ domain: "acme.com" })]);
    expect(rec.data?.decisionMakers?.map((c) => c.name)).toEqual(["Demo Founder", "Ravi K"]);
    expect(rec.data?.decisionMakers?.[0]).toMatchObject({ source: "both", apolloId: "ap1" });
    // search is free: no Apollo credit reserved by research itself
    expect((await t.deps.stores.enrichment.creditsUsed("2026-03-02")).find((u) => u.provider === "apollo")).toBeUndefined();
  });

  it("an Apollo search failure does not fail research", async () => {
    const { t } = setup();
    Object.assign(t.deps.apollo, { searchPeople: async () => { throw new Error("403"); } });
    await evaluateLead(t.deps, "L1", { reason: "on_demand", requestedBy: "rep_1" });
    await t.drain();
    const rec = (await t.deps.stores.research.forLead("L1"))[0]!;
    expect(rec.status).toBe("done");
    expect(rec.data?.decisionMakers?.map((c) => c.source)).toEqual(["web"]);
  });

  it("reveal uses one Apollo credit, stores the contact, audits, and does not charge twice", async () => {
    const { t, reveals } = setup();
    const r = await revealContact(t.deps, "L1", { apolloId: "ap2" }, "rep_1");
    expect(r).toMatchObject({ status: "done", contact: { email: "ravi@acme.com", revealedBy: "rep_1" } });
    expect((await revealContact(t.deps, "L1", { apolloId: "ap2" }, "rep_1")).status).toBe("already_revealed");
    expect(reveals).toHaveLength(1);
    const day = t.deps.clock.now().toISOString().slice(0, 10);
    expect((await t.deps.stores.enrichment.creditsUsed(day)).find((u) => u.provider === "apollo")?.used).toBe(1);
    expect(await revealedContacts(t.deps, "L1")).toHaveLength(1);
    expect((await t.deps.stores.audit.forRecord({ type: "lead", id: "L1" }))[0]).toMatchObject({ action: "contact.reveal" });
  });

  it("not found releases the credit", async () => {
    const { t, setRevealed } = setup();
    setRevealed(null);
    expect((await revealContact(t.deps, "L1", { apolloId: "zz" }, "rep_1")).status).toBe("not_found");
    const day = t.deps.clock.now().toISOString().slice(0, 10);
    expect((await t.deps.stores.enrichment.creditsUsed(day)).find((u) => u.provider === "apollo")?.used ?? 0).toBe(0);
  });
});

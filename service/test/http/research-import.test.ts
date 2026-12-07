import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";

function setup() {
  const t = setupEnrichment({});
  t.crm.addLead({ id: "R1", firstName: "Asha", lastName: "Rao", title: "CEO", company: "Acme", email: "asha@acme.com", country: "US" } as never);
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login };
}

describe("research import (subscription runs)", () => {
  it("prep returns the app's prompt and schema; import stores research through the gate without AI or enrichment", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    const prep = (await t.app.inject({ method: "POST", url: "/api/research/import", payload: { kind: "prompts", ids: ["R1"] }, cookies: mgr })).json();
    expect(prep.schema.type).toBe("object");
    expect(prep.leads[0].prompt).toContain("Acme");
    // A valid answer: what the fake research model produces for this prompt.
    const output = await t.llm.structured({ task: "lead_research", system: prep.leads[0].system, prompt: prep.leads[0].prompt, schema: (await import("../../src/schemas/research.js")).ResearchLlmOutput });
    const before = t.llm.calls.length;
    const r = (await t.app.inject({ method: "POST", url: "/api/research/import", payload: { zohoLeadId: "R1", output, model: "claude-fable-5-1 (subscription)" }, cookies: mgr })).json();
    expect(r.status).toBe("done");
    expect(r.gate.outcome).toMatch(/pass|hold/);
    expect(t.llm.calls.length).toBe(before); // no AI call (no research, no fact check)
    expect(await t.deps.stores.enrichment.forLead("R1")).toHaveLength(0); // no paid enrichment
    const rec = (await t.deps.stores.research.forLead("R1"))[0]!;
    expect(rec.model).toBe("claude-fable-5-1 (subscription)");
  });
  it("rejects invalid output and salespeople", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    const bad = (await t.app.inject({ method: "POST", url: "/api/research/import", payload: { zohoLeadId: "R1", output: { nope: 1 } }, cookies: mgr })).json();
    expect(bad.status).toBe("failed");
    const rep = await t.login("rep_1");
    expect((await t.app.inject({ method: "POST", url: "/api/research/import", payload: { zohoLeadId: "R1", output: {} }, cookies: rep })).statusCode).toBe(403);
  });
  it("free search facts and Clay company records come in through the same endpoint; an unknown kind is refused", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    const post = (payload: object) => t.app.inject({ method: "POST", url: "/api/research/import", payload, cookies: mgr });
    expect((await post({ kind: "free_facts", items: [{ zohoLeadId: "R1", title: "CFO", org: "Acme" }, { title: "no id" }] })).json()).toMatchObject({ stored: 1 });
    // Clay's record is kept on the lead's latest research: none yet, so it is reported, not stored.
    expect((await post({ kind: "clay_facts", items: [{ zohoLeadId: "R1", name: "Acme Inc" }] })).json()).toEqual({ stored: 0, noResearch: 1 });
    expect((await post({ kind: "something" })).statusCode).toBe(400);
  });
  it("Clay's people search: the person's title is stored with the company; a title in the free facts is labelled Clay (7 Dec 2026 held-lead run)", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    const post = (payload: object) => t.app.inject({ method: "POST", url: "/api/research/import", payload, cookies: mgr });
    const prep = (await post({ kind: "prompts", ids: ["R1"] })).json();
    const output = await t.llm.structured({ task: "lead_research", system: prep.leads[0].system, prompt: prep.leads[0].prompt, schema: (await import("../../src/schemas/research.js")).ResearchLlmOutput });
    await post({ zohoLeadId: "R1", output });
    // Walson Data Solutions: Clay found Saranya Vivekanandan there as "Director, Co-Founder".
    expect((await post({ kind: "clay_facts", items: [{ zohoLeadId: "R1", name: "WALSON DATA SOLUTIONS", size: "2-10",
      person: { title: "Director, Co-Founder", company: "WALSON DATA SOLUTIONS", linkedin: "https://www.linkedin.com/in/saran-vivek-aa70a238/" } }] })).json()).toEqual({ stored: 1, noResearch: 0 });
    const data = (await t.deps.stores.research.forLead("R1"))[0]!.data!;
    expect(data.clayCompany).toMatchObject({ name: "WALSON DATA SOLUTIONS", size: "2-10" });
    expect(data.clayPoc).toMatchObject({ title: "Director, Co-Founder", company: "WALSON DATA SOLUTIONS", linkedinUrl: "https://www.linkedin.com/in/saran-vivek-aa70a238/" });
    // Only the person's company known: it is the company name.
    await post({ kind: "clay_facts", items: [{ zohoLeadId: "R1", person: { title: "CEO", company: "S.Aradhana Knitting Mills" } }] });
    expect((await t.deps.stores.research.forLead("R1"))[0]!.data!.clayCompany?.name).toBe("S.Aradhana Knitting Mills");
    const { loadFreeFacts, freeFactsNote } = await import("../../src/services/free-facts.js");
    await post({ kind: "free_facts", items: [{ zohoLeadId: "R2", title: "Founder", org: "Arora Energy", titleSource: "clay" }, { zohoLeadId: "R3", title: "CFO", titleSource: "bogus" }] });
    const facts = await loadFreeFacts(t.deps);
    expect(freeFactsNote(facts.R2)).toContain("Clay title: Founder at Arora Energy");
    expect(freeFactsNote(facts.R3)).toContain("Apollo title: CFO");
  });
});

/** Clay's search as a free title and company source: the matching rules come from the 7 Dec 2026 hand run over held leads. */
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { loadAppConfig } from "../../src/config/load.js";
import { applyClayFacts, clayCompanyCounts, clayPeopleQuery, clayRoom, clayTarget, clayWorthAsking, notCompanyDomain, pickClayPerson } from "../../src/research/clay.js";
import { createClaySearch } from "../../src/adapters/clay/search.js";
import { ClayQuotaError, ClayRejectedError, type ClayCompany, type ClayPerson, type ClaySearchPort } from "../../src/ports/clay.js";
import { TransientError } from "../../src/ports/index.js";
import { setupEnrichment } from "../enrichment/helpers.js";
import type { ResearchData } from "../../src/schemas/research.js";

const config = loadAppConfig(fileURLToPath(new URL("../../../config", import.meta.url)));
const deps = { config } as never;
const data = (website: string | null = null, found = !!website) => ({ company: { found, website }, poc: { decisionMaker: "unknown" } }) as unknown as ResearchData;
const person = (name: string, company: string, title: string, companyDomain: string | null = null, isCurrent = true): ClayPerson => {
  const [first, ...rest] = name.split(" ");
  return { name, firstName: first!, lastName: rest[rest.length - 1] ?? null, linkedinUrl: `https://www.linkedin.com/in/${first!.toLowerCase()}`, experiences: [{ company, companyDomain, title, isCurrent }] };
};
const co = (name: string, domain: string, size: string | null = "2-10 employees"): ClayCompany => ({ name, domain, size, country: "IN", industry: null, linkedinUrl: null });

describe("Clay lookup: where to search and the query", () => {
  it("never takes free mail, its typos, placeholders, schools or alumni forwarding as the lead's domain", () => {
    for (const d of ["gamil.com", "gmil.com", "rocketmail.com", "email.com", "123.com", "123gmail.com", "email.iimcal.ac.in", "kit.ac.in", "mitwpu.edu.in", "iitdalumni.com", "privaterelay.appleid.com"])
      expect(notCompanyDomain(deps, d), d).toBe(true);
    for (const d of ["walsondata.com", "strivien.com", "initsolutions.in"]) expect(notCompanyDomain(deps, d), d).toBe(false);
  });
  it("searches the own work domain, else the site research confirmed, else the company name (Gmail lead)", () => {
    expect(clayTarget(deps, { company: "Walson" }, "walsondata.com", data(), "Saranya Vivekanandan")).toEqual({ kind: "domain", domain: "walsondata.com", own: true });
    expect(clayTarget(deps, { company: "Harrods Corleone Limited" }, undefined, data("https://www.harrodscorleone.com/"), "Deepaali Vora")).toEqual({ kind: "domain", domain: "harrodscorleone.com", own: false });
    expect(clayTarget(deps, { company: "KST SHIP TRADING PVT LTD" }, undefined, data(), "Pankaj Sharma")).toEqual({ kind: "name", keyword: "ship" });
    // Nothing to go on: a generic or placeholder company, or a one-word name.
    expect(clayTarget(deps, { company: "Self employed" }, undefined, data(), "Ricky Jham")).toBeNull();
    expect(clayTarget(deps, { company: "Multiple Organizations" }, undefined, data(), "OP Ravindran Nair")).toBeNull();
    expect(clayTarget(deps, { company: "Acme" }, undefined, data(), "Lateef")).toBeNull();
  });
  it("asks for the person's current job at the company: Clay returns a title only for a job the query matched", () => {
    expect(clayPeopleQuery("Saranya Vivekanandan", { kind: "domain", domain: "walsondata.com", own: true }))
      .toBe('select from people where full_name contains "Saranya" and full_name contains "Vivekanandan" and experiences.any(is_current = true and company.domain = "walsondata.com")');
    expect(clayPeopleQuery("Capt. Pankaj Sharma", { kind: "name", keyword: "kst" })).toContain('experiences.any(is_current = true and company_name contains "kst")');
    expect(clayPeopleQuery('Ab"c', { kind: "name", keyword: "x" })).toBeNull();
  });
  it("is not asked for holds a title or company record cannot change", () => {
    expect(clayWorthAsking(["dm_unknown", "needs_review"])).toBe(true);
    expect(clayWorthAsking(["company_not_found", "pre_score_below_min"])).toBe(true);
    expect(clayWorthAsking(["duplicate_lead"])).toBe(false);
    expect(clayWorthAsking(["off_service", "dm_unknown"])).toBe(false);
    expect(clayWorthAsking([])).toBe(false);
  });
});

describe("Clay lookup: strict matching (7 Dec 2026 run)", () => {
  const walson = { kind: "domain", domain: "walsondata.com", own: true } as const;
  it("takes the same person's current job at the lead's company", () => {
    expect(pickClayPerson([person("Saranya Vivekanandan", "WALSON DATA SOLUTIONS", "Director, Co-Founder", "walsondata.com")], "Saranya Vivekanandan", "Walson", walson))
      .toMatchObject({ title: "Director, Co-Founder", company: "WALSON DATA SOLUTIONS" });
    // Another person, a past job, or a company name typed as the person's name: no.
    expect(pickClayPerson([person("Priya Vivekanandan", "WALSON DATA SOLUTIONS", "Director", "walsondata.com")], "Saranya Vivekanandan", "Walson", walson)).toBeNull();
    expect(pickClayPerson([person("Saranya Vivekanandan", "WALSON DATA SOLUTIONS", "Director", "walsondata.com", false)], "Saranya Vivekanandan", "Walson", walson)).toBeNull();
    expect(pickClayPerson([person("Aspirox Pvt. Ltd.", "Aspirox", "Managing Director", "aspirox.co.in")], "Aspirox Pvt. Ltd.", "Aspirox", { kind: "domain", domain: "aspirox.co.in", own: true })).toBeNull();
  });
  it("by company name, only one company may match: \"amazon\" takes Amazon itself, two Hondas take none", () => {
    const amazon = ["Amazon", "Amazon Seller", "Amazon Virtual Assistant Services"].map((c) => person("Junaid Khan", c, "Associate"));
    expect(pickClayPerson(amazon, "Junaid Khan", "amazon", { kind: "name", keyword: "amazon" })?.company).toBe("Amazon");
    const honda = ["Honda Motorcycle & Scooter India Pvt. Ltd.", "Honda Cars India Ltd"].map((c) => person("Ajit Singh", c, "Manager"));
    expect(pickClayPerson(honda, "Ajit Singh", "Honda", { kind: "name", keyword: "honda" })).toBeNull();
    // One shared word is not the same company ("business" / Orange Business in the Apollo run).
    expect(pickClayPerson([person("Ravi Kumar", "Orange Business", "Director")], "Ravi Kumar", "business", { kind: "name", keyword: "business" })).toBeNull();
  });
  it("the company record at the domain counts only with the person there, the same name, or the own domain named like it", () => {
    expect(clayCompanyCounts(co("Strivien Technologies Pvt Ltd", "strivien.com"), { kind: "domain", domain: "strivien.com", own: true }, "", "Pavuluri Kiran", false)).toBe(true);
    expect(clayCompanyCounts(co("Harrods Corleone", "harrodscorleone.com"), { kind: "domain", domain: "harrodscorleone.com", own: false }, "Harrods Corleone Limited", "Deepaali Vora", false)).toBe(true);
    // A wrong site research found (gaana.com for a lead whose company is "No"), or the person's own name as the domain: no.
    expect(clayCompanyCounts(co("Gaana", "gaana.com"), { kind: "domain", domain: "gaana.com", own: false }, "No", "Anandh Nandan", false)).toBe(false);
    expect(clayCompanyCounts(co("Maniyar Capital", "maniyar.com"), { kind: "domain", domain: "maniyar.com", own: true }, "Hotel Taj Lands End", "Shahrukh Maniyar", false)).toBe(false);
    expect(clayCompanyCounts(co("YOGIJI DIGI", "ydgroup.com"), { kind: "domain", domain: "ydgroup.com", own: true }, "", "Navit Gill", true)).toBe(true);
  });
});

function fakeClay(o: { people?: ClayPerson[]; companies?: ClayCompany[]; remaining?: number; fail?: Error }) {
  const calls: string[] = [];
  const quota = { limit: 1000, used: 0, remaining: o.remaining ?? 900, resetsAt: "2099-01-01T00:00:00Z" };
  const port: ClaySearchPort = {
    async people(query) { calls.push(query); if (o.fail) throw o.fail; return { people: o.people ?? [], quota }; },
    async companies(query) { calls.push(query); if (o.fail) throw o.fail; return { companies: o.companies ?? [], quota }; },
  };
  return { port, calls };
}
function clayDeps(port: ClaySearchPort, env: Record<string, number> = {}) {
  const t = setupEnrichment({});
  return { t, deps: { ...t.deps, claySearch: port, env: { ...t.deps.env, ...env } } as never };
}

describe("applyClayFacts", () => {
  it("stores the title, the company record and when it was looked up; the next research does not ask again", async () => {
    const f = fakeClay({ people: [person("Saranya Vivekanandan", "WALSON DATA SOLUTIONS", "Director, Co-Founder", "walsondata.com")], companies: [co("WALSON DATA SOLUTIONS", "walsondata.com")] });
    const { deps } = clayDeps(f.port);
    const out = await applyClayFacts(deps, { company: "Walson" }, "walsondata.com", data(), "Saranya Vivekanandan");
    expect(out.clayPoc).toMatchObject({ title: "Director, Co-Founder", company: "WALSON DATA SOLUTIONS" });
    expect(out.clayCompany).toMatchObject({ name: "WALSON DATA SOLUTIONS", size: "2-10" });
    expect(out.clayCheckedAt).toBeTruthy();
    expect(f.calls).toEqual([expect.stringContaining('company.domain = "walsondata.com"'), 'select from companies where domain = "walsondata.com"']);
    expect(await applyClayFacts(deps, { company: "Walson" }, "walsondata.com", out, "Saranya Vivekanandan")).toBe(out);
    expect(f.calls).toHaveLength(2);
  });
  it("a lead with nothing to search with is marked checked without a call", async () => {
    const f = fakeClay({});
    const { deps } = clayDeps(f.port);
    const out = await applyClayFacts(deps, { company: "" }, undefined, data(), "Lateef");
    expect(out.clayCheckedAt).toBeTruthy();
    expect(out.clayPoc).toBeUndefined();
    expect(f.calls).toHaveLength(0);
  });
  it("stops when the plan's results run low, after the day's lookups, and after a 402; a failure leaves the lead to try again", async () => {
    const low = fakeClay({ remaining: 10 });
    const a = clayDeps(low.port);
    await applyClayFacts(a.deps, { company: "Walson" }, "walsondata.com", data(), "Saranya Vivekanandan"); // learns the quota
    const second = await applyClayFacts(a.deps, { company: "Acme" }, "acme.com", data(), "Asha Rao");
    expect(second.clayCheckedAt).toBeUndefined();
    expect(low.calls).toHaveLength(2); // the second lead was not searched

    const capped = fakeClay({});
    const b = clayDeps(capped.port, { CLAY_DAILY_LEADS: 1 });
    await applyClayFacts(b.deps, { company: "Walson" }, "walsondata.com", data(), "Saranya Vivekanandan");
    expect((await applyClayFacts(b.deps, { company: "Acme" }, "acme.com", data(), "Asha Rao")).clayCheckedAt).toBeUndefined();

    const quota = fakeClay({ fail: new ClayQuotaError("clay 402") });
    const c = clayDeps(quota.port);
    const d0 = data();
    expect(await applyClayFacts(c.deps, { company: "Walson" }, "walsondata.com", d0, "Saranya Vivekanandan")).toBe(d0);
    const after = fakeClay({});
    expect(await applyClayFacts({ ...(c.deps as object), claySearch: after.port } as never, { company: "Acme" }, "acme.com", d0, "Asha Rao")).toBe(d0);
    expect(after.calls).toHaveLength(0); // the 402 blocks lookups until the next day

    const busy = fakeClay({ fail: new TransientError("clay 429", 1000, 429) });
    const e = clayDeps(busy.port);
    expect(await applyClayFacts(e.deps, { company: "Walson" }, "walsondata.com", d0, "Saranya Vivekanandan")).toBe(d0);
  });
  it("review fixes: a refused query is checked (not picked first every day); an imported title is not searched again; a low quota with no reset date blocks a day only", async () => {
    const refused = fakeClay({ fail: new ClayRejectedError("clay 400: bad query") });
    const a = clayDeps(refused.port);
    expect((await applyClayFacts(a.deps, { company: "Walson" }, "walsondata.com", data(), "Saranya Vivekanandan")).clayCheckedAt).toBeTruthy();

    const imported = fakeClay({});
    const b = clayDeps(imported.port);
    const withTitle = { ...data(), clayPoc: { title: "Founder", company: "Acme", linkedinUrl: null, at: "2026-12-07T00:00:00Z" } };
    expect(await applyClayFacts(b.deps, { company: "Acme" }, "acme.com", withTitle, "Asha Rao")).toBe(withTitle);
    expect(imported.calls).toHaveLength(0);

    const c = clayDeps(fakeClay({}).port);
    const t = (c.deps as { stores: { kv: { set(k: string, v: string): Promise<void> } }; clock: { now(): Date } });
    const old = new Date(t.clock.now().getTime() - 2 * 86_400_000).toISOString();
    await t.stores.kv.set("clay:quota", JSON.stringify({ limit: 100, used: 95, remaining: 5, resetsAt: null, at: old }));
    expect(await clayRoom(c.deps)).toBe(true);
    await t.stores.kv.set("clay:quota", JSON.stringify({ limit: 100, used: 95, remaining: 5, resetsAt: null, at: t.clock.now().toISOString() }));
    expect(await clayRoom(c.deps)).toBe(false);
  });
  it("two people of the same name at one company: no title (we cannot tell which is the lead)", () => {
    const a = person("Amit Kumar", "Infosys", "Senior Engineer", "infosys.com"), b = { ...person("Amit Kumar", "Infosys", "Director", "infosys.com"), linkedinUrl: "https://www.linkedin.com/in/amit-2" };
    expect(pickClayPerson([a, b], "Amit Kumar", "Infosys", { kind: "domain", domain: "infosys.com", own: true })).toBeNull();
    expect(pickClayPerson([a, a], "Amit Kumar", "Infosys", { kind: "domain", domain: "infosys.com", own: true })?.title).toBe("Senior Engineer");
  });
});

describe("Clay in research and the daily step", () => {
  const GATED = { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall", skipWhenWorkEmail: false } } as never;
  // A Gmail lead with no title: research cannot settle the role, so the lead is held as "role unknown".
  const saranya = { id: "L1", firstName: "Saranya", lastName: "Vivekanandan", company: "Walson Data Solutions", email: "saranya@gmail.com", country: "US", ownerId: "rep_1" };
  const walsonHit = [person("Saranya Vivekanandan", "WALSON DATA SOLUTIONS", "Director, Co-Founder", "walsondata.com")];

  it("a held lead is looked up in Clay before People Data Labs: a clear Clay title settles the role and PDL is not asked", async () => {
    const f = fakeClay({ people: walsonHit });
    const pdlCalls: unknown[] = [];
    const t = setupEnrichment({ config: GATED, extra: { claySearch: f.port, pdl: { findPerson: async (q: unknown) => { pdlCalls.push(q); return null; } } } as never });
    t.crm.addLead(saranya as never);
    const { evaluateLead } = await import("../../src/research/orchestrator.js");
    await evaluateLead(t.deps, "L1", { reason: "on_demand", noEnrich: true });
    await t.drain();
    const rec = (await t.deps.stores.research.forLead("L1"))[0]!;
    expect(rec.status).toBe("done");
    expect(f.calls[0]).toContain('company_name contains "walson"');
    expect(rec.data?.clayPoc).toMatchObject({ title: "Director, Co-Founder" });
    expect(rec.data?.clayCheckedAt).toBeTruthy();
    expect(rec.gate?.reasons).not.toContain("dm_unknown");
    expect(rec.gate?.dmBasis).toBe("clay_title");
    expect(pdlCalls).toHaveLength(0);
  });

  it("the daily step looks up held leads once and re-checks only those Clay found something for", async () => {
    const f = fakeClay({ people: walsonHit });
    const t = setupEnrichment({ config: GATED });
    t.crm.addLead(saranya as never);
    t.crm.addLead({ ...saranya, id: "L2", firstName: "Lateef", lastName: "", company: "" } as never);
    const { evaluateLead } = await import("../../src/research/orchestrator.js");
    for (const id of ["L1", "L2"]) { await evaluateLead(t.deps, id, { reason: "on_demand", noEnrich: true }); await t.drain(); }
    // Held before Clay existed (no lookup yet).
    for (const id of ["L1", "L2"]) {
      const r = (await t.deps.stores.research.forLead(id))[0]!;
      if (r.status === "done") await t.deps.stores.research.setGate(r.id, { ...r.gate!, outcome: "hold", reasons: ["dm_unknown", "needs_review"] });
    }
    const { clayDaily } = await import("../../src/research/clay-daily.js");
    const pdlCalls: unknown[] = [];
    const deps = { ...t.deps, claySearch: f.port, pdl: { findPerson: async (q: unknown) => { pdlCalls.push(q); return null; } } } as never;
    const r = await clayDaily(deps);
    expect(r.found).toBe(1);
    expect(pdlCalls).toHaveLength(0); // the daily Clay step never spends People Data Labs matches
    const l1 = (await t.deps.stores.research.forLead("L1"))[0]!;
    expect(l1.data?.clayPoc?.title).toBe("Director, Co-Founder");
    expect(l1.gate?.reasons).not.toContain("dm_unknown");
    // Once a day, and a lead already looked up is never picked again.
    expect((await clayDaily(deps)).picked).toBe(0);
  });
});

describe("Clay search adapter", () => {
  it("creates the search, runs it with the key header, and reads titles from the matched jobs", async () => {
    const seen: Array<{ url: string; body: unknown; key: string | null }> = [];
    const fetchFake = (async (url: string, init: RequestInit) => {
      seen.push({ url, body: JSON.parse(String(init.body)), key: new Headers(init.headers).get("clay-api-key") });
      if (url.endsWith("/search/query-mode")) return new Response(JSON.stringify({ search_id: "s1", source_type: "people" }), { status: 200 });
      return new Response(JSON.stringify({ data: [{ clay_profile_id: 1, name: "Saranya Vivekanandan", first_name: "Saranya", last_name: "Vivekanandan", linkedin_url: "https://www.linkedin.com/in/saran-vivek-aa70a238/",
        location: {}, matched_experiences: [{ company: "WALSON DATA SOLUTIONS", company_domain: "WalsonData.com", title: "Director, Co-Founder", is_current: true }] }],
        has_more: false, source_type: "people", period_quota: { limit: 1000000, used: 12, remaining: 999988, resets_at: "2027-01-01T00:00:00Z" } }), { status: 200 });
    }) as unknown as typeof fetch;
    const clay = createClaySearch({ apiKey: "k1", fetch: fetchFake, baseUrl: "https://clay.test/public/v0" });
    const r = await clay.people("select from people where x", 3);
    expect(seen.map((s) => s.url)).toEqual(["https://clay.test/public/v0/search/query-mode", "https://clay.test/public/v0/search/query-mode/s1/run"]);
    expect(seen[0]!.body).toEqual({ query: "select from people where x" });
    expect(seen[1]!.body).toEqual({ limit: 3, clamp_to_search_limit: true });
    expect(seen.every((s) => s.key === "k1")).toBe(true);
    expect(r.people[0]).toMatchObject({ firstName: "Saranya", experiences: [{ companyDomain: "walsondata.com", title: "Director, Co-Founder", isCurrent: true }] });
    expect(r.quota).toEqual({ limit: 1000000, used: 12, remaining: 999988, resetsAt: "2027-01-01T00:00:00Z" });
  });
  it("402 is the plan's quota used up; 429 is busy (retry later)", async () => {
    const status = (s: number) => createClaySearch({ apiKey: "k", fetch: (async () => new Response("{}", { status: s, headers: { "retry-after": "7" } })) as unknown as typeof fetch });
    await expect(status(402).people("q", 1)).rejects.toBeInstanceOf(ClayQuotaError);
    await expect(status(400).people("q", 1)).rejects.toBeInstanceOf(ClayRejectedError);
    await expect(status(401).people("q", 1)).rejects.not.toBeInstanceOf(ClayRejectedError); // a bad key is not the lead's fault
    await expect(status(429).companies("q", 1)).rejects.toMatchObject({ httpStatus: 429, retryAfterMs: 7000 });
  });
});

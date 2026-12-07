/** People Data Labs as a second title source (7 Dec 2026): adapter, the same-person-same-company match, the monthly cap. */
import { beforeEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { createPdl } from "../../src/adapters/pdl/client.js";
import { applyPdlFacts, forgetPdlAnswers, heldOnlyForRole, pdlMatches } from "../../src/research/pdl.js";
import { loadAppConfig } from "../../src/config/load.js";
import type { PdlPerson } from "../../src/ports/index.js";
import type { ResearchData } from "../../src/schemas/research.js";

const config = loadAppConfig(fileURLToPath(new URL("../../../config", import.meta.url)));
const data = (website: string | null, found = true) => ({ company: { found, website }, poc: { linkedinUrl: null, decisionMaker: "unknown" } }) as unknown as ResearchData;
const amit: PdlPerson = { likelihood: 8, fullName: "amit kumar", firstName: "amit", lastName: "kumar", title: "founder", companyName: "myonlinejet", companyDomain: "myonlinejet.com", linkedinUrl: "linkedin.com/in/amit" };

function deps(o: { person?: PdlPerson | null | Error; cap?: number; used?: number; calls?: unknown[]; kvFails?: boolean } = {}) {
  const kv = new Map<string, string>();
  if (o.used) kv.set("pdl:matches:2026-12", String(o.used));
  return {
    kv,
    d: {
      config, env: { PDL_MONTHLY_CAP: o.cap ?? 90 }, clock: { now: () => new Date("2026-12-07T00:00:00Z") }, log: { info: () => undefined, warn: () => undefined },
      stores: { kv: { get: async (k: string) => kv.get(k) ?? null, set: async (k: string, v: string) => { if (o.kvFails) throw new Error("db"); kv.set(k, v); } } },
      pdl: { findPerson: async (q: unknown) => { o.calls?.push(q); if (o.person instanceof Error) throw o.person; return o.person ?? null; } },
    } as never,
  };
}

describe("People Data Labs", () => {
  beforeEach(() => forgetPdlAnswers());
  it("adapter: name + company in, title and employer out; no match is null; out of credits is a retryable error", async () => {
    const urls: string[] = [];
    const reply = (status: number, body: unknown) => async (u: URL) => { urls.push(String(u)); return new Response(JSON.stringify(body), { status }); };
    const ok = createPdl({ apiKey: "k", fetch: reply(200, { likelihood: 8, data: { full_name: "amit kumar", first_name: "amit", last_name: "kumar", job_title: "founder", job_company_name: "myonlinejet", job_company_website: "https://www.myonlinejet.com/", linkedin_url: "linkedin.com/in/amit" } }) as never });
    expect(await ok.findPerson({ name: "Amit Kumar", company: "myonlinejet.com" })).toEqual(amit);
    expect(urls[0]).toContain("/v5/person/enrich?name=Amit+Kumar&company=myonlinejet.com");
    expect(await createPdl({ apiKey: "k", fetch: reply(404, {}) as never }).findPerson({ name: "A B", company: "x.com" })).toBeNull();
    await expect(createPdl({ apiKey: "k", fetch: reply(402, {}) as never }).findPerson({ name: "A B", company: "x.com" })).rejects.toThrow(/pdl 402/);
  });

  it("counts a title only for the same person at the lead's company (Jayanta Makur: same profile, other employer)", () => {
    expect(pdlMatches(amit, "Amit Kumar", null, "myonlinejet.com")).toBe(true);
    expect(pdlMatches({ ...amit, companyDomain: undefined }, "Amit Kumar", null, "myonlinejet.com")).toBe(true); // name = site label
    expect(pdlMatches({ ...amit, companyDomain: undefined, companyName: "MyOnlineJet Pvt Ltd" }, "Amit Kumar", "MyOnlineJet", undefined)).toBe(true);
    const jayanta: PdlPerson = { likelihood: 9, firstName: "jayanta", lastName: "makur", title: "site engineer", companyName: "mallick infra construction private limited" };
    expect(pdlMatches(jayanta, "Jayanta Makur", "Neo Metaliks Ltd.", "neometaliks.com")).toBe(false);
    expect(pdlMatches({ ...amit, firstName: "sumit" }, "Amit Kumar", null, "myonlinejet.com")).toBe(false);
    expect(pdlMatches({ ...amit, likelihood: 4 }, "Amit Kumar", null, "myonlinejet.com")).toBe(false);
    expect(pdlMatches({ ...amit, title: undefined }, "Amit Kumar", null, "myonlinejet.com")).toBe(false);
  });

  it("looks the contact up once by the website research found, stores the title and counts the match", async () => {
    const calls: unknown[] = [];
    const { d, kv } = deps({ person: amit, calls });
    const out = await applyPdlFacts(d, { company: null }, undefined, data("https://myonlinejet.com/about"), "Amit Kumar");
    expect(calls).toEqual([{ name: "Amit Kumar", company: "myonlinejet.com" }]);
    expect(out.pdlPoc).toEqual({ title: "founder", company: "myonlinejet", linkedinUrl: "linkedin.com/in/amit", likelihood: 8 });
    expect(out.pdlCheckedAt).toBeTruthy();
    expect(kv.get("pdl:matches:2026-12")).toBe("1");
    expect(await applyPdlFacts(d, { company: null }, undefined, out, "Amit Kumar")).toBe(out); // once
    expect(calls).toHaveLength(1);
  });

  it("a match at another employer is counted but not used; no match is free and recorded", async () => {
    const other = deps({ person: { ...amit, companyName: "other co", companyDomain: "other.com" } });
    const o = await applyPdlFacts(other.d, { company: null }, "myonlinejet.com", data(null), "Amit Kumar");
    expect(o.pdlPoc).toBeNull();
    expect(other.kv.get("pdl:matches:2026-12")).toBe("1");
    const none = deps({ person: null });
    const n = await applyPdlFacts(none.d, { company: null }, "myonlinejet.com", data(null), "Amit Kumar");
    expect(n.pdlPoc).toBeNull();
    expect(n.pdlCheckedAt).toBeTruthy();
    expect(none.kv.get("pdl:matches:2026-12")).toBeUndefined();
  });

  it("never asks when the month's matches are used up, the name is one word, nothing names the company, or PDL is off; a failed call is tried again later", async () => {
    const calls: unknown[] = [];
    const base = data(null, false);
    expect(await applyPdlFacts(deps({ person: amit, used: 90, calls }).d, { company: "MyOnlineJet" }, undefined, base, "Amit Kumar")).toBe(base);
    expect(await applyPdlFacts(deps({ person: amit, cap: 0, calls }).d, { company: "MyOnlineJet" }, undefined, base, "Amit Kumar")).toBe(base);
    expect(await applyPdlFacts(deps({ person: amit, calls }).d, { company: "MyOnlineJet" }, undefined, base, "Silvester")).toBe(base);
    expect(await applyPdlFacts(deps({ person: amit, calls }).d, { company: "Self employed" }, undefined, base, "Amit Kumar")).toBe(base);
    expect(calls).toEqual([]);
    const { d: noPdl } = deps();
    expect(await applyPdlFacts({ ...(noPdl as object), pdl: undefined } as never, { company: "MyOnlineJet" }, undefined, base, "Amit Kumar")).toBe(base);
    const failed = await applyPdlFacts(deps({ person: new Error("pdl 429") }).d, { company: "MyOnlineJet" }, undefined, base, "Amit Kumar");
    expect(failed).toBe(base);
    expect(failed.pdlCheckedAt).toBeUndefined();
  });

  it("asks only when the role is the only thing holding the lead (a title could not release it otherwise)", () => {
    expect(heldOnlyForRole(["dm_unknown"])).toBe(true);
    expect(heldOnlyForRole(["dm_unknown", "needs_review"])).toBe(true);
    expect(heldOnlyForRole(["company_not_found", "dm_unknown"])).toBe(false);
    expect(heldOnlyForRole(["needs_review"])).toBe(false);
  });

  it("a match is never paid for twice: the answer is kept if the count cannot be saved, and a second run for the same person reuses it", async () => {
    const calls: unknown[] = [];
    const out = await applyPdlFacts(deps({ person: amit, calls, kvFails: true }).d, { company: null }, "myonlinejet.com", data(null), "Amit Kumar");
    expect(out.pdlPoc?.title).toBe("founder");
    const again = await applyPdlFacts(deps({ person: amit, calls }).d, { company: null }, "myonlinejet.com", data(null), "Amit Kumar");
    expect(again.pdlPoc?.title).toBe("founder");
    expect(calls).toHaveLength(1);
  });
});

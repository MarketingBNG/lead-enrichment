/** PDL job history, the AI job check and the daily PDL step (7 Dec 2026). */
import { beforeEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { forgetPdlAnswers, readPdl } from "../../src/research/pdl.js";
import { applyJobCheck } from "../../src/research/job-check.js";
import { pdlDaily } from "../../src/research/pdl-daily.js";
import { setResearchPause } from "../../src/research/pause.js";
import { evaluateLead } from "../../src/research/orchestrator.js";
import { loadAppConfig } from "../../src/config/load.js";
import { setupEnrichment } from "../enrichment/helpers.js";
import type { PdlPerson } from "../../src/ports/index.js";
import type { ResearchData } from "../../src/schemas/research.js";

const config = loadAppConfig(fileURLToPath(new URL("../../../config", import.meta.url)));
// Jayanta Makur (7 Dec 2026): PDL's current job is elsewhere; Neo Metaliks is in his history with no dates.
const jayanta: PdlPerson = { likelihood: 9, firstName: "jayanta", lastName: "makur", title: "site engineer", companyName: "mallick infra construction private limited",
  linkedinUrl: "linkedin.com/in/jm", experience: [
    { company: "mallick infra construction private limited", title: "site engineer", start: "2020-06" },
    { company: "neo metaliks ltd.", companyDomain: "neometaliks.com", title: "project engineer" },
  ] };

describe("PDL job history", () => {
  it("same person elsewhere: kept for the job check; the lead's company with no dates is a hint, not a title", () => {
    const r = readPdl(jayanta, "Jayanta Makur", "Neo Metaliks Ltd.", "neometaliks.com");
    expect(r.pdlPoc).toBeNull();
    expect(r.pdlOther).toEqual({ title: "site engineer", company: "mallick infra construction private limited", linkedinUrl: "linkedin.com/in/jm", likelihood: 9,
      leadCompanyTitle: "project engineer", leftLeadCompanyAt: null });
  });
  it("the lead's company with a start and no end is a second current job: its title is used", () => {
    const p = { ...jayanta, experience: [{ company: "neo metaliks ltd.", companyDomain: "neometaliks.com", title: "director", start: "2019-01" }] };
    expect(readPdl(p, "Jayanta Makur", "Neo Metaliks Ltd.", "neometaliks.com").pdlPoc).toMatchObject({ title: "director", via: "history" });
  });
  it("an end month means they left: shown, no title", () => {
    const p = { ...jayanta, experience: [{ company: "neo metaliks ltd.", title: "director", start: "2019-01", end: "2021-03" }] };
    const r = readPdl(p, "Jayanta Makur", "Neo Metaliks Ltd.", "neometaliks.com");
    expect(r.pdlPoc).toBeNull();
    expect(r.pdlOther?.leftLeadCompanyAt).toBe("2021-03");
  });
  it("a different person, or a weak match, gives nothing", () => {
    expect(readPdl({ ...jayanta, firstName: "ravi" }, "Jayanta Makur", "Neo Metaliks Ltd.", "neometaliks.com")).toEqual({ pdlPoc: null });
    expect(readPdl({ ...jayanta, likelihood: 3 }, "Jayanta Makur", "Neo Metaliks Ltd.", "neometaliks.com")).toEqual({ pdlPoc: null });
  });
});

const other = { title: "site engineer", company: "mallick infra", linkedinUrl: "linkedin.com/in/jm", likelihood: 9, leadCompanyTitle: "project engineer", leftLeadCompanyAt: null };
const data = (o: Partial<ResearchData> = {}) => ({ company: { found: true, website: null }, poc: { decisionMaker: "unknown" }, pdlOther: other, ...o }) as unknown as ResearchData;

function deps(answer: unknown, o: { cap?: number; available?: boolean } = {}) {
  const kv = new Map<string, string>();
  const asked: Array<{ task: string; prompt: string; webSearch?: { maxUses: number } }> = [];
  const d = {
    config, env: { JOB_CHECK_DAILY_CAP: o.cap ?? 10 }, clock: { now: () => new Date("2026-12-07T00:00:00Z") }, log: { info: () => undefined, warn: () => undefined },
    stores: { kv: { get: async (k: string) => kv.get(k) ?? null, set: async (k: string, v: string) => { kv.set(k, v); } } },
    llm: { available: o.available ?? true, structured: async (a: never) => { asked.push(a); if (answer instanceof Error) throw answer; return answer; } },
  } as never;
  return { d, kv, asked };
}

describe("AI job check", () => {
  it("yes with a title and a source: the title settles the role (pdlPoc via job_check); one call, 2 searches at most, counted", async () => {
    const { d, kv, asked } = deps({ atLeadCompany: "yes", title: "Director", employer: "Neo Metaliks", sourceUrl: "https://neometaliks.com/team", note: "team page" });
    const out = await applyJobCheck(d, { company: "Neo Metaliks Ltd." }, "neometaliks.com", data(), "Jayanta Makur");
    expect(out.pdlPoc).toMatchObject({ title: "Director", via: "job_check", sourceUrl: "https://neometaliks.com/team" });
    expect(out.jobCheck?.atLeadCompany).toBe("yes");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.task).toBe("lead_job_check");
    expect(asked[0]!.webSearch?.maxUses).toBe(2);
    expect(asked[0]!.prompt).toContain("Jayanta Makur");
    expect(kv.get("jobcheck:day:2026-12-07")).toBe("1");
    expect(await applyJobCheck(d, { company: "Neo Metaliks Ltd." }, "neometaliks.com", out, "Jayanta Makur")).toBe(out); // once
  });
  it("no, unknown, or yes without a real web address: recorded, no title", async () => {
    for (const a of [{ atLeadCompany: "no", title: "Site Engineer", employer: "Mallick Infra", sourceUrl: "https://x", note: "" },
      { atLeadCompany: "unknown", title: null, employer: null, sourceUrl: null, note: "" },
      { atLeadCompany: "yes", title: "Director", employer: null, sourceUrl: null, note: "" },
      { atLeadCompany: "yes", title: "Director", employer: null, sourceUrl: "linkedin", note: "" },
      { atLeadCompany: "yes", title: "Director", employer: null, sourceUrl: "n/a", note: "" }]) {
      const out = await applyJobCheck(deps(a).d, { company: "Neo Metaliks Ltd." }, "neometaliks.com", data(), "Jayanta Makur");
      expect(out.pdlPoc).toBeUndefined();
      expect(out.jobCheck?.atLeadCompany).toBe(a.atLeadCompany);
    }
  });
  it("never runs: nothing from PDL to check, PDL already settled it, they left, the day's checks are used, AI is off, or research is paused", async () => {
    const yes = { atLeadCompany: "yes", title: "Director", employer: null, sourceUrl: "https://x", note: "" };
    const cases: Array<[ReturnType<typeof deps>, ResearchData]> = [
      [deps(yes), data({ pdlOther: null })],
      [deps(yes), data({ pdlPoc: { title: "Founder", company: null, linkedinUrl: null, likelihood: 8 } })],
      [deps(yes), data({ pdlOther: { ...other, leftLeadCompanyAt: "2021-03" } })],
      [deps(yes, { cap: 0 }), data()],
      [deps(yes, { available: false }), data()],
    ];
    for (const [x, input] of cases) {
      expect(await applyJobCheck(x.d, { company: "Neo Metaliks Ltd." }, "neometaliks.com", input, "Jayanta Makur")).toBe(input);
      expect(x.asked).toHaveLength(0);
    }
    const full = deps(yes, { cap: 1 }); full.kv.set("jobcheck:day:2026-12-07", "1");
    expect(await applyJobCheck(full.d, { company: "Neo Metaliks Ltd." }, "neometaliks.com", data(), "Jayanta Makur")).toEqual(data());
    const paused = deps(yes);
    await setResearchPause(paused.d, true, { id: "ops" }, "test");
    expect(await applyJobCheck(paused.d, { company: "Neo Metaliks Ltd." }, "neometaliks.com", data(), "Jayanta Makur")).toEqual(data());
    expect(paused.asked).toHaveLength(0);
  });
  it("a failed call leaves the lead as it was (tried again another day) but still counts toward the day", async () => {
    const { d, kv } = deps(new Error("overloaded"));
    const input = data();
    expect(await applyJobCheck(d, { company: "Neo Metaliks Ltd." }, "neometaliks.com", input, "Jayanta Makur")).toBe(input);
    expect(kv.get("jobcheck:day:2026-12-07")).toBe("1");
  });
});

describe("daily PDL step", () => {
  beforeEach(() => forgetPdlAnswers());
  it("looks up held leads whose only hold is the role (and those read under PDL v1), once a day, then runs the job check", async () => {
    const t = setupEnrichment({ config: { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall", skipWhenWorkEmail: false } } as never });
    for (const id of ["L1", "L2", "L3"]) t.crm.addLead({ id, firstName: "Jayanta", lastName: "Makur", company: "Neo Metaliks Ltd.", email: `j${id}@gmail.com`, country: "India", leadStatus: "Untouched Lead" } as never);
    for (const id of ["L1", "L2", "L3"]) { await evaluateLead(t.deps, id, { reason: "new" }); await t.drain(); }
    const set = async (id: string, reasons: string[], extra: Record<string, unknown> = {}) => {
      const rec = (await t.deps.stores.research.forLead(id))[0]!;
      await t.deps.stores.research.setData(rec.id, { ...rec.data!, ...extra });
      await t.deps.stores.research.setGate(rec.id, { ...rec.gate!, outcome: "hold", reasons });
    };
    await set("L1", ["dm_unknown"]);
    await set("L2", ["dm_unknown", "needs_review"], { pdlCheckedAt: "2026-12-07T00:00:00.000Z" }); // read under v1: asked again
    await set("L3", ["company_not_found", "dm_unknown"]); // a title could not release it
    const asked: unknown[] = [];
    (t.deps as { pdl?: unknown }).pdl = { findPerson: async (q: unknown) => { asked.push(q); return jayanta; } };
    t.llm.setResponder("lead_job_check", () => ({ atLeadCompany: "no", title: null, employer: "Mallick Infra", sourceUrl: "https://x", note: "moved" }));
    const r = await pdlDaily(t.deps);
    expect(r.picked).toBe(2);
    expect(asked).toHaveLength(1); // the same person + company is asked once and reused
    for (const id of ["L1", "L2"]) {
      const d = (await t.deps.stores.research.forLead(id))[0]!.data!;
      expect(d.pdlVersion).toBe(2);
      expect(d.pdlOther?.company).toBe("mallick infra construction private limited");
      expect(d.jobCheck?.atLeadCompany).toBe("no");
    }
    expect((await t.deps.stores.research.forLead("L3"))[0]!.data!.pdlCheckedAt).toBeUndefined();
    expect((await pdlDaily(t.deps)).picked).toBe(0); // once a day
  });

  it("a lead PDL cannot be asked about waits 30 days instead of taking a place every day; no step once the month's matches are used", async () => {
    const t = setupEnrichment({ config: { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall", skipWhenWorkEmail: false } } as never });
    t.crm.addLead({ id: "S1", firstName: "Silvester", company: "Power Trans", email: "s@gmail.com", country: "India", leadStatus: "Untouched Lead" } as never);
    await evaluateLead(t.deps, "S1", { reason: "new" }); await t.drain();
    const rec = (await t.deps.stores.research.forLead("S1"))[0]!;
    await t.deps.stores.research.setGate(rec.id, { ...rec.gate!, outcome: "hold", reasons: ["dm_unknown"] });
    const asked: unknown[] = [];
    (t.deps as { pdl?: unknown }).pdl = { findPerson: async (q: unknown) => { asked.push(q); return null; } };
    expect((await pdlDaily(t.deps)).picked).toBe(1);
    expect(asked).toHaveLength(0); // one-word name: never asked
    expect((await t.deps.stores.research.forLead("S1"))[0]!.data!.pdlTriedAt).toBeTruthy();
    t.clock.advance(86_400_000);
    expect((await pdlDaily(t.deps)).picked).toBe(0); // waits 30 days
    t.clock.advance(31 * 86_400_000);
    await t.deps.stores.kv.set(`pdl:matches:${t.clock.now().toISOString().slice(0, 7)}`, "90");
    expect((await pdlDaily(t.deps)).picked).toBe(0); // month's matches used up
  });
});

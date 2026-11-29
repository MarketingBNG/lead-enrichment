/** AC3 (§17.3, §8): a concise, reviewable pre-call brief from CRM and approved enrichment data. */
import { describe, expect, it } from "vitest";
import { acceptance, clayRow, deliver } from "./harness.js";

const SECTIONS = ["who", "whyNow", "hypothesis", "history", "opener", "questions", "watchOuts", "goal"] as const;

describe("AC3 pre-call brief", () => {
  it("GET /api/briefs returns all 8 §8 sections with labelled provenance and length caps", async () => {
    const h = acceptance();
    await deliver(h, h.clay(clayRow()));
    const lead = [...h.crm.leads.values()][0]!;
    const res = await h.api(lead.ownerId!, "GET", `/api/briefs/lead/${lead.id}`);
    expect(res.statusCode, res.body).toBe(200);
    const b = res.json();
    for (const s of SECTIONS) expect(b, s).toHaveProperty(s);
    expect(b.who).toMatchObject({ name: "Asha Patel", role: "CFO", company: "Acme", accountOwner: "Riya Rep" });
    expect(b.openTasks.length).toBeGreaterThan(0);                 // history section: open tasks from the CRM
    expect(b.provenance).toEqual({ hypothesis: "generated", opener: "generated", questions: "generated" });
    expect(b.whyNow.length).toBeLessThanOrEqual(3);
    expect(b.hypothesis.length).toBeGreaterThan(0);
    expect(b.hypothesis.length).toBeLessThanOrEqual(400);
    expect(b.opener.length).toBeLessThanOrEqual(400);
    expect(b.questions.length).toBeGreaterThanOrEqual(3);
    expect(b.questions.length).toBeLessThanOrEqual(6);
    expect(b.watchOuts.length).toBeLessThanOrEqual(4);
    expect(b.history.length).toBeLessThanOrEqual(5);
    expect(b.openTasks.length).toBeLessThanOrEqual(5);
    expect(typeof b.goal).toBe("string");
    expect(b.goal.length).toBeGreaterThan(0);
    expect(JSON.stringify(b).length).toBeLessThan(4000);           // concise: readable in under two minutes
  });

  it("falls back to labelled playbook questions when the LLM fails; a rep cannot read another rep's brief", async () => {
    const h = acceptance();
    await deliver(h, h.clay(clayRow()));
    const lead = [...h.crm.leads.values()][0]!;
    h.llm.failNext("brief", new Error("llm down"));
    const res = await h.api("rep_1", "GET", `/api/briefs/lead/${lead.id}?refresh=1`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().provenance.questions).toBe("playbook");
    expect(res.json().questions.length).toBeGreaterThanOrEqual(3);
    expect((await h.api("rep_2", "GET", `/api/briefs/lead/${lead.id}`)).statusCode).toBe(403);
  });
});

describe("bug 17: brief refresh is limited", () => {
  it("a second refresh within the cooldown serves the cached brief; the per-user daily cap returns 429", async () => {
    const h = acceptance();
    await deliver(h, h.clay(clayRow()));
    const lead = [...h.crm.leads.values()][0]!;
    const url = `/api/briefs/lead/${lead.id}?refresh=1`;
    const llmBefore = h.llm.calls.filter((c) => c.task === "brief").length;
    expect((await h.api(lead.ownerId!, "GET", url)).statusCode).toBe(200);
    const afterFirst = h.llm.calls.filter((c) => c.task === "brief").length;
    expect(afterFirst).toBeGreaterThan(llmBefore);
    expect((await h.api(lead.ownerId!, "GET", url)).statusCode).toBe(200);
    expect(h.llm.calls.filter((c) => c.task === "brief").length).toBe(afterFirst); // cooldown: no new AI call
    const { BRIEF_REFRESH_DAILY_CAP } = await import("../../src/http/routes/briefs.js");
    await h.deps.stores.kv.set(`briefrefresh:rec:lead:${lead.id}`, "0");
    const day = h.deps.clock.now().toISOString().slice(0, 10);
    await h.deps.stores.kv.set(`briefrefresh:user:${lead.ownerId}:${day}`, String(BRIEF_REFRESH_DAILY_CAP));
    expect((await h.api(lead.ownerId!, "GET", url)).statusCode).toBe(429);
  });
});

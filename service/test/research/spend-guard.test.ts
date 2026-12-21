/** Spend guard: month-end projection, one warning at 70% and one at 90%, and the pause switch for paid research. */
import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { evaluateLead } from "../../src/research/orchestrator.js";
import { submitHeldBatch, type BatchesClient } from "../../src/research/batch.js";
import { researchAudit } from "../../src/research/audit.js";
import { retryCreditFailures } from "../../src/research/credit-retry.js";
import { getResearchPause, PAUSE_KEY, researchPaused, setResearchPause } from "../../src/research/pause.js";
import { levelOf, projectMonthEnd, spendFigures, spendGuardCheck, warningText } from "../../src/research/spend-guard.js";
import { defaultInterval, JOBS } from "../../src/jobs/scheduler.js";
import type { LlmUsage } from "../../src/ports/index.js";

const usage = (o: Partial<LlmUsage> & { model: string }): LlmUsage & { model: string } =>
  ({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, webSearches: 0, requests: 0, ...o });
/** 100 web searches = $1 at list price, whatever the model. */
const dollars = (n: number) => [usage({ model: "claude-haiku-5-5", webSearches: n * 100 })];
const cfg = { monthlyBudgetUsd: 150, monthlyCap: 3600 };

describe("spend figures", () => {
  it("adds up the estimated dollars and the share of each limit", () => {
    const s = spendFigures(dollars(108), 1800, cfg, new Date("2026-12-16T00:00:00.000Z"));
    expect(s).toMatchObject({ month: "2026-12", aiUsd: 108, budgetUsd: 150, researchCalls: 1800, researchCap: 3600, pctBudget: 72, pctCalls: 50, level: 70 });
    // 15 of 31 days gone: 108 / (15/31) = 223.2
    expect(s.projectedUsd).toBe(223.2);
  });

  it("takes the higher of the two measures for the warning level", () => {
    expect(spendFigures(dollars(30), 3300, cfg, new Date("2026-12-20T00:00:00.000Z"))).toMatchObject({ pctBudget: 20, pctCalls: 92, level: 90 });
    expect(spendFigures(dollars(30), 100, cfg, new Date("2026-12-20T00:00:00.000Z")).level).toBe(0);
    expect([69, 70, 89, 90, 140].map(levelOf)).toEqual([0, 70, 70, 90, 90]);
  });

  it("a limit of 0 gives no percentage instead of dividing by zero", () => {
    expect(spendFigures(dollars(30), 100, { monthlyBudgetUsd: 0, monthlyCap: 0 }, new Date("2026-12-20T00:00:00.000Z"))).toMatchObject({ pctBudget: null, pctCalls: null, level: 0 });
  });

  it("does not project in the first two days of a month, and never past the month's end", () => {
    expect(projectMonthEnd(10, new Date("2026-12-01T06:00:00.000Z"))).toBeNull();
    expect(projectMonthEnd(10, new Date("2026-12-02T23:59:00.000Z"))).toBeNull();
    expect(projectMonthEnd(10, new Date("2026-12-03T00:00:00.000Z"))).toBe(155);
    expect(projectMonthEnd(60, new Date("2026-02-15T00:00:00.000Z"))).toBe(120); // 14 of 28 days
    expect(projectMonthEnd(60, new Date("2026-12-31T23:59:59.000Z"))).toBeCloseTo(60, 0);
  });

  it("the warning says the numbers in plain words", () => {
    const text = warningText(spendFigures(dollars(108), 1800, cfg, new Date("2026-12-16T00:00:00.000Z")));
    expect(text).toBe("AI use has reached 72% of this month's limit: $108 of the $150 budget, 1,800 of 3,600 research calls. At this pace the month would end near $223 (a rough estimate)."
      + " New research stops by itself when the call limit is reached. A manager can pause research on the Overview page.");
  });
});

function setup(now = "2026-12-16T00:00:00.000Z") {
  const t = setupEnrichment({ now, config: { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall", research: { monthlyBudgetUsd: 150, monthlyCap: 3600 } } } as never });
  const spend = { usd: 0 };
  // The month's usage comes from the research rows; the tests set the dollars directly.
  const real = t.deps.stores.research.overview.bind(t.deps.stores.research);
  t.deps.stores.research.overview = async (a, b, c) => ({ ...(await real(a, b, c)), usage: dollars(spend.usd) });
  return { ...t, spend };
}

describe("spendGuardCheck", () => {
  it("warns once at 70% and once at 90%, to the alert channel and the activity log", async () => {
    const t = setup();
    t.spend.usd = 90; // 60%
    expect(await spendGuardCheck(t.deps)).toMatchObject({ level: 0, warned: false });
    expect(t.notifier.notifications).toHaveLength(0);

    t.spend.usd = 108; // 72%
    expect(await spendGuardCheck(t.deps)).toMatchObject({ level: 70, warned: true, pct: 72 });
    expect(t.notifier.notifications).toHaveLength(1);
    expect(t.notifier.notifications[0]).toMatchObject({ userId: "all-managers" });
    expect(t.notifier.notifications[0]!.message).toContain("72% of this month's limit");
    expect(t.notifier.notifications[0]!.link).toContain("/team-report?tab=research");

    t.spend.usd = 120; // 80%: same level, no second message
    expect(await spendGuardCheck(t.deps)).toMatchObject({ level: 70, warned: false });
    expect(t.notifier.notifications).toHaveLength(1);

    t.spend.usd = 140; // 93%
    expect(await spendGuardCheck(t.deps)).toMatchObject({ level: 90, warned: true });
    expect(await spendGuardCheck(t.deps)).toMatchObject({ level: 90, warned: false });
    expect(t.notifier.notifications).toHaveLength(2);

    const log = await t.deps.stores.activity!.list({ action: "research.spend_warning", limit: 10 } as never);
    expect(log.items).toHaveLength(2);
    expect(log.items.every((i) => i.actorType === "system")).toBe(true);
  });

  it("a month that starts above 90% gets one warning, and a new month starts clean", async () => {
    const t = setup();
    t.spend.usd = 149;
    expect(await spendGuardCheck(t.deps)).toMatchObject({ level: 90, warned: true });
    expect(t.notifier.notifications).toHaveLength(1);
    t.clock.set("2027-01-20T00:00:00.000Z");
    t.spend.usd = 110;
    expect(await spendGuardCheck(t.deps)).toMatchObject({ level: 70, warned: true });
    expect(t.notifier.notifications).toHaveLength(2);
  });

  it("a failing alert channel does not fail the check or repeat the warning", async () => {
    const t = setup();
    t.spend.usd = 140;
    t.deps.notifier.notify = async () => { throw new Error("webhook down"); };
    expect(await spendGuardCheck(t.deps)).toMatchObject({ level: 90, warned: true });
    expect(await spendGuardCheck(t.deps)).toMatchObject({ warned: false });
  });

  it("runs hourly as a job when research is on", () => {
    const t = setup();
    expect(JOBS.spendGuard).toBeTypeOf("function");
    expect(defaultInterval(t.deps, "spendGuard")).toBe(3_600_000);
    const off = setupEnrichment({ config: { enrichment: { research: { enabled: false } } } as never });
    expect(defaultInterval(off.deps, "spendGuard")).toBe(0);
  });
});

describe("pause switch", () => {
  const addLead = (t: ReturnType<typeof setup>, id = "L1") =>
    t.crm.addLead({ id, lastName: "Rao", firstName: "Asha", company: "Acme", title: "CFO", email: `${id.toLowerCase()}@acme-${id.toLowerCase()}.com`, country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1" });

  it("is off by default; pausing records who and when; resuming clears it", async () => {
    const t = setup();
    expect(await getResearchPause(t.deps)).toEqual({ paused: false });
    const p = await setResearchPause(t.deps, true, { id: "mgr_1", name: "Meera" }, "  spend is running ahead  ");
    expect(p).toEqual({ paused: true, by: "mgr_1", byName: "Meera", at: "2026-12-16T00:00:00.000Z", reason: "spend is running ahead" });
    expect(await researchPaused(t.deps)).toBe(true);
    expect(await setResearchPause(t.deps, false, { id: "mgr_1" })).toEqual({ paused: false });
    expect(await researchPaused(t.deps)).toBe(false);
    expect(await t.deps.stores.kv.get(PAUSE_KEY)).toBeFalsy();
  });

  it("a setting that cannot be read counts as paused (spending stops), and resume clears it", async () => {
    const t = setup();
    await t.deps.stores.kv.set(PAUSE_KEY, "{not json");
    expect((await getResearchPause(t.deps, { fresh: true })).paused).toBe(true);
    await setResearchPause(t.deps, false, { id: "mgr_1" });
    expect(await researchPaused(t.deps)).toBe(false);
  });

  it("while paused no research starts, nothing is stored and no credit is reserved; after resume it runs", async () => {
    const t = setup();
    addLead(t);
    await setResearchPause(t.deps, true, { id: "mgr_1" });
    const calls = t.llm.calls.length;
    expect(await evaluateLead(t.deps, "L1", { reason: "new" })).toEqual({ status: "research_capped", paused: true });
    expect(await evaluateLead(t.deps, "L1", { reason: "on_demand", requestedBy: "rep_1" })).toEqual({ status: "research_capped", paused: true });
    await t.drain();
    expect(t.llm.calls.length).toBe(calls);
    expect(await t.deps.stores.research.forLead("L1", 10)).toHaveLength(0);
    expect(await t.deps.stores.enrichment.creditsUsedInRange("2026-12-01", "2027-01-01")).toEqual([]);

    await setResearchPause(t.deps, false, { id: "mgr_1" });
    expect((await evaluateLead(t.deps, "L1", { reason: "new" })).status).toBe("queued");
    await t.drain();
    expect((await t.deps.stores.research.forLead("L1", 10))[0]!.status).toBe("done");
  });

  it("free decisions still run while paused: a lead held on its title alone costs nothing and is stored", async () => {
    const t = setup();
    t.crm.addLead({ id: "J1", lastName: "Two", company: "Beta", title: "Sales Executive", email: "b@beta.com", ownerId: "rep_1" });
    await setResearchPause(t.deps, true, { id: "mgr_1" });
    const r = await evaluateLead(t.deps, "J1", { reason: "new" });
    expect(r.status).toBe("held");
    expect(r.paused).toBeUndefined();
  });

  it("batch submits and the weekly audit wait too", async () => {
    const t = setup();
    (t.deps as { batches?: BatchesClient }).batches = { async create() { throw new Error("must not be called"); }, async retrieve(id) { return { id, processing_status: "ended" }; }, async results() { return (async function* () { /* none */ })(); } };
    (t.deps.env as Record<string, unknown>).ANTHROPIC_API_KEY = "test";
    await setResearchPause(t.deps, true, { id: "mgr_1" });
    expect(await submitHeldBatch(t.deps, 10)).toEqual({ submitted: 0, reason: "research is paused" });
    const calls = t.llm.calls.length;
    expect(await researchAudit(t.deps, { force: true })).toEqual({ ran: false });
    expect(t.llm.calls.length).toBe(calls);
  });
});

describe("pause route and what the screens are told", () => {
  async function server() {
    const t = setup();
    t.crm.addLead({ id: "R1", lastName: "One", firstName: "Asha", company: "Acme", title: "CFO", email: "a@acme.com", country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1" });
    const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
    const login = async (userId: string) => {
      const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
      return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    };
    return { ...t, app, login };
  }

  it("a manager pauses and resumes; a salesperson cannot; a bad body is refused", async () => {
    const t = await server();
    const mgr = await t.login("mgr_1"), rep = await t.login("rep_1");
    expect((await t.app.inject({ method: "POST", url: "/api/research/pause", cookies: rep, payload: { paused: true } })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: "/api/research/pause", cookies: rep })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/api/research/pause", cookies: mgr, payload: { paused: "yes" } })).statusCode).toBe(400);
    expect(await researchPaused(t.deps)).toBe(false);

    const on = await t.app.inject({ method: "POST", url: "/api/research/pause", cookies: mgr, payload: { paused: true, reason: "budget" } });
    expect(on.statusCode).toBe(200);
    expect(on.json()).toMatchObject({ paused: true, by: "mgr_1", reason: "budget" });
    expect((await t.app.inject({ method: "GET", url: "/api/research/pause", cookies: mgr })).json()).toMatchObject({ paused: true, by: "mgr_1" });

    // The rep's Research button gets 429 with paused, the Leads page badge and the Overview are told.
    const r = await t.app.inject({ method: "POST", url: "/api/leads/R1/research", cookies: rep, payload: {} });
    expect(r.statusCode).toBe(429);
    expect(r.json()).toEqual({ status: "research_capped", paused: true });
    expect((await t.app.inject({ method: "GET", url: "/api/enrichment/usage", cookies: rep })).json().research.paused).toBe(true);
    const ov = (await t.app.inject({ method: "GET", url: "/api/overview", cookies: mgr })).json();
    expect(ov.spend.pause).toMatchObject({ paused: true, by: "mgr_1", reason: "budget" });
    expect(ov.spend).toMatchObject({ budgetUsd: 150, researchCap: 3600, level: 0, pctCalls: 0 });
    expect(ov.spend).toHaveProperty("projectedUsd");

    // A paid fact check is refused rather than skipped; the free re-check still works.
    expect((await t.app.inject({ method: "POST", url: "/api/research/recheck", cookies: mgr, payload: { factCheck: true } })).statusCode).toBe(409);
    expect((await t.app.inject({ method: "POST", url: "/api/research/recheck", cookies: mgr, payload: { noEnrich: true } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "POST", url: "/api/research/rerun", cookies: mgr, payload: { set: "held", batch: true } })).json()).toMatchObject({ submitted: 0 });

    const off = await t.app.inject({ method: "POST", url: "/api/research/pause", cookies: mgr, payload: { paused: false } });
    expect(off.json()).toEqual({ paused: false });
    expect((await t.app.inject({ method: "POST", url: "/api/leads/R1/research", cookies: rep, payload: {} })).statusCode).toBe(202);
  });

  it("both changes are in the activity log with the person and plain words", async () => {
    const t = await server();
    const mgr = await t.login("mgr_1");
    await t.app.inject({ method: "POST", url: "/api/research/pause", cookies: mgr, payload: { paused: true, reason: "budget" } });
    await t.app.inject({ method: "POST", url: "/api/research/pause", cookies: mgr, payload: { paused: false } });
    await new Promise((r) => setTimeout(r, 20)); // the log is written after the reply
    const log = await t.deps.stores.activity!.list({ action: "research.", limit: 10 } as never);
    expect(log.items.map((i) => [i.action, i.label, i.actorId]).sort()).toEqual([
      ["research.pause", "Paused AI research: budget", "mgr_1"],
      ["research.resume", "Resumed AI research", "mgr_1"],
    ]);
  });
});

describe("pause after a run was queued", () => {
  it("a run queued before the pause does not call the AI, gives the credit back and does not count against the lead", async () => {
    const t = setup();
    t.crm.addLead({ id: "Q1", lastName: "Rao", firstName: "Asha", company: "Acme", title: "CFO", email: "q1@acme-q1.com", country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1" });
    expect((await evaluateLead(t.deps, "Q1", { reason: "new" })).status).toBe("queued");
    await setResearchPause(t.deps, true, { id: "mgr_1" });
    const calls = t.llm.calls.length;
    await t.drain();
    expect(t.llm.calls.length).toBe(calls);
    const rec = (await t.deps.stores.research.forLead("Q1", 5))[0]!;
    expect(rec.status).toBe("failed");
    expect(rec.error).toMatch(/^research was paused/);
    expect((await t.deps.stores.enrichment.creditsUsedInRange("2026-12-01", "2027-01-01")).find((x) => x.provider === "research")?.used ?? 0).toBe(0);
    // While still paused the retry job leaves it waiting.
    expect(await retryCreditFailures(t.deps)).toMatchObject({ waiting: 1, queued: 0 });
    await setResearchPause(t.deps, false, { id: "mgr_1" });
    // After resume the retry job (every 10 minutes) queues it again by itself.
    expect(await retryCreditFailures(t.deps)).toMatchObject({ waiting: 1, queued: 1 });
    await t.drain();
    expect((await t.deps.stores.research.forLead("Q1", 5))[0]!.status).toBe("done");
  });

  it("a re-queued run stopped by a second pause is re-queued again after the next resume", async () => {
    const t = setup();
    t.crm.addLead({ id: "Q2", lastName: "Rao", firstName: "Asha", company: "Acme", title: "CFO", email: "q2@acme-q2.com", country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1" });
    expect((await evaluateLead(t.deps, "Q2", { reason: "new" })).status).toBe("queued");
    await setResearchPause(t.deps, true, { id: "mgr_1" });
    await t.drain();
    await setResearchPause(t.deps, false, { id: "mgr_1" });
    expect(await retryCreditFailures(t.deps)).toMatchObject({ queued: 1 });
    // Paused again before the re-queued run started.
    await setResearchPause(t.deps, true, { id: "mgr_1" });
    await t.drain();
    expect((await t.deps.stores.research.forLead("Q2", 5))[0]!.error).toMatch(/^research was paused/);
    await setResearchPause(t.deps, false, { id: "mgr_1" });
    expect(await retryCreditFailures(t.deps)).toMatchObject({ queued: 1 });
    await t.drain();
    expect((await t.deps.stores.research.forLead("Q2", 5))[0]!.status).toBe("done");
  });

  it("an API key that may not spend can pause but not resume", async () => {
    const t = setup();
    const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "ops_1" } });
    const ops = { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    const key = (await app.inject({ method: "POST", url: "/api/admin/api-keys", payload: { name: "tool", role: "manager", canSpend: false }, cookies: ops })).json().key as string;
    expect((await app.inject({ method: "POST", url: "/api/research/pause", headers: { "x-api-key": key }, payload: { paused: true } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/research/pause", headers: { "x-api-key": key }, payload: { paused: false } })).statusCode).toBe(403);
    expect(await researchPaused(t.deps)).toBe(true);
  });
});

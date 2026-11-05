import { describe, expect, it } from "vitest";
import { ALLOWED_TRANSITIONS, canTransition, inferStageCandidate, isAllowedTransition, missingEvidence } from "../../src/core/stageRules.js";
import { checkNextAction, firstTouchTask, followUpTask, discoveryFollowUpTask, proposalFollowUpTask, handoverTasks, reactivationTask, recoveryTask, responseTask, isActiveLead, isActiveOpportunity } from "../../src/core/nextAction.js";
import { flagForValidation } from "../../src/core/extractionPolicy.js";
import { findStaleLeads, findStaleOpportunities } from "../../src/core/stale.js";
import { computeOverview, rate, coverage } from "../../src/core/metrics.js";
import { canonicalLeadStatus, canonicalStage, zohoLeadStatus, zohoStage } from "../../src/core/mapping.js";
import { OpportunityStage, type NextAction } from "../../src/schemas/canonical.js";
import { lead, opp, policy, sla, stageEvidence } from "./fixtures.js";

const now = new Date("2026-11-05T06:00:00Z"); // Thursday 11:30 IST
const noSignals = { proposalSent: false, demoDone: false, termsDiscussed: false, commitment: false, lostSignal: false };
const task = (dueAt: string, status: NextAction["status"] = "open"): NextAction => ({ id: "t", type: "x", subject: "s", dueAt, ownerId: "o", status, source: "system", linked: { type: "lead", id: "L1" } });

describe("transition matrix", () => {
  const expected: Record<string, string[]> = {
    discovery: ["qualified_opportunity", "demo_presentation", "proposal", "negotiation", "won", "lost"],
    qualified_opportunity: ["demo_presentation", "proposal", "negotiation", "won", "lost"],
    demo_presentation: ["proposal", "negotiation", "won", "lost"],
    proposal: ["negotiation", "won", "lost"],
    negotiation: ["won", "lost"],
    won: ["delivery_in_progress"],
    lost: ["discovery"],
    delivery_in_progress: ["delivery_completed"],
    delivery_completed: ["deal_complete"],
    deal_complete: [],
  };
  for (const from of OpportunityStage.options) {
    for (const to of OpportunityStage.options) {
      const allowed = expected[from]!.includes(to);
      it(`${from} -> ${to} ${allowed ? "allowed" : "blocked"}`, () => {
        expect(isAllowedTransition(from, to)).toBe(allowed);
      });
    }
  }
  it("matrix constant equals expectation", () => {
    for (const s of OpportunityStage.options) expect([...ALLOWED_TRANSITIONS[s]].sort()).toEqual([...expected[s]!].sort());
  });
  it("legacy (null) stage may enter active pipeline or lost but not won", () => {
    expect(isAllowedTransition(null, "proposal")).toBe(true);
    expect(isAllowedTransition(null, "won")).toBe(false);
  });
});

describe("evidence", () => {
  it("missingEvidence treats empty string and empty array as missing", () => {
    const o = opp({ discovery: { problemStatement: "", stakeholders: [] } });
    expect(missingEvidence(o, "discovery", stageEvidence)).toEqual(["discovery.problemStatement", "discovery.stakeholders"]);
    expect(missingEvidence(opp({ amount: 5, stageEvidence: "call", nextActionAt: "2026-11-06T00:00:00Z" }), "proposal", stageEvidence)).toEqual([]);
  });
  it("canTransition combines matrix and evidence", () => {
    expect(canTransition(opp(), "proposal", policy)).toEqual({ ok: false, missing: ["amount", "stageEvidence", "nextActionAt"], reason: "missing required evidence" });
    expect(canTransition(opp({ stage: "proposal" }), "discovery", policy)).toMatchObject({ ok: false, missing: [] });
    expect(canTransition(opp({ stage: "proposal" }), "proposal", policy).ok).toBe(false);
    expect(canTransition(opp({ lossReason: "Price" }), "lost", policy)).toEqual({ ok: true, missing: [] });
  });
});

describe("inferStageCandidate", () => {
  it("returns null without signals", () => expect(inferStageCandidate(opp(), {}, noSignals)).toBeNull());
  it("discovery -> qualified when facts complete", () => {
    expect(inferStageCandidate(opp(), { problemStatement: "p", useCase: "u", timeline: "lt_30d", budgetSignal: "mentioned" }, noSignals)?.to).toBe("qualified_opportunity");
    expect(inferStageCandidate(opp(), { problemStatement: "p", useCase: "u", timeline: "lt_30d", budgetSignal: "unknown" }, noSignals)).toBeNull();
  });
  it("picks furthest supported forward stage", () => {
    expect(inferStageCandidate(opp(), {}, { ...noSignals, demoDone: true, proposalSent: true })?.to).toBe("proposal");
    expect(inferStageCandidate(opp({ stage: "proposal" }), {}, { ...noSignals, commitment: true })?.to).toBe("won");
    expect(inferStageCandidate(opp({ stage: "discovery" }), {}, { ...noSignals, commitment: true })).toBeNull();
    expect(inferStageCandidate(opp({ stage: "proposal" }), {}, { ...noSignals, demoDone: true })).toBeNull();
  });
  it("lost signal and non-active stages", () => {
    expect(inferStageCandidate(opp(), {}, { ...noSignals, lostSignal: true })?.to).toBe("lost");
    expect(inferStageCandidate(opp({ stage: "won" }), {}, { ...noSignals, lostSignal: true })).toBeNull();
  });
});

describe("next action", () => {
  it("active predicates", () => {
    expect(isActiveLead(lead())).toBe(true);
    expect(isActiveLead(lead({ status: "nurture" }))).toBe(false);
    expect(isActiveLead(lead({ converted: true }))).toBe(false);
    expect(isActiveLead(lead({ salesOsManaged: false }))).toBe(false);
    expect(isActiveOpportunity(opp())).toBe(true);
    expect(isActiveOpportunity(opp({ stage: "won" }))).toBe(false);
  });
  it("checkNextAction", () => {
    expect(checkNextAction({}, [], now, sla)).toEqual({ ok: false, violation: "missing" });
    expect(checkNextAction({}, [task("2026-11-06T00:00:00Z")], now, sla)).toEqual({ ok: true });
    expect(checkNextAction({}, [task("2026-11-05T00:00:00Z")], now, sla)).toEqual({ ok: false, violation: "overdue", overdueHours: 6 });
    expect(checkNextAction({ nextActionAt: "2026-11-07T00:00:00Z" }, [], now, sla)).toEqual({ ok: true });
    expect(checkNextAction({}, [task("2026-11-09T00:00:00Z", "done")], now, sla).ok).toBe(false);
  });
  it("task builders set source system, rationale and SLA due dates", () => {
    const ref = { type: "lead" as const, id: "L1" };
    const tasks = [
      firstTouchTask(lead({ firstName: "Asha" }), "o", now, sla),
      followUpTask(ref, "o", 2, "linkedin", now, sla),
      discoveryFollowUpTask(ref, "o", now, sla),
      proposalFollowUpTask(ref, "o", now, sla),
      ...handoverTasks("O1", "o", ["a", "b"], now),
      reactivationTask(ref, "o", now, 90),
      recoveryTask(ref, "o", now, "missing next action"),
      responseTask(ref, "o", now, "email"),
    ];
    for (const t of tasks) { expect(t.source).toBe("system"); expect(t.rationale).toBeTruthy(); }
    expect(tasks[0]!.dueAt).toBe("2026-11-06T06:00:00.000Z");
    expect(tasks[1]!.dueAt).toBe("2026-11-10T06:00:00.000Z"); // Thu + 3 business days
    expect(tasks[2]!.dueAt).toBe("2026-11-06T06:00:00.000Z");
    expect(tasks[4]!.linked).toEqual({ type: "opportunity", id: "O1" });
    expect(tasks.length).toBe(9);
  });
});

describe("flagForValidation", () => {
  const ev = [{ quote: "we have budget" }];
  it("applies all rules and drops null values", () => {
    const out = flagForValidation([
      { field: "useCase", value: "x", confidence: "high", evidence: ev },
      { field: "useCase", value: "x", confidence: "medium", evidence: ev },
      { field: "budgetSignal", value: "confirmed", confidence: "high", evidence: ev },
      { field: "painImpact", value: "y", confidence: "high", evidence: [] },
      { field: "currentProcess", value: null, confidence: "high", evidence: ev },
    ], policy);
    expect(out.map((f) => f.requiresValidation)).toEqual([false, true, true, true]);
    expect(flagForValidation([{ field: "useCase", value: "x", confidence: "high", evidence: ev }], { extraction: { ...policy.extraction, autoApplyMinConfidence: "never" } })[0]!.requiresValidation).toBe(true);
  });
});

describe("stale", () => {
  it("lead stale after 7 days, escalates to manager after 72 overdue hours", () => {
    const fresh = lead({ id: "a", modifiedAt: "2026-11-01T06:00:00Z" });
    const owner = lead({ id: "b", lastContactedAt: "2026-10-28T06:00:00Z" }); // 8 days: 24h overdue
    const mgr = lead({ id: "c", modifiedAt: "2026-10-20T06:00:00Z" }); // 16 days
    const none = lead({ id: "d" });
    const inactive = lead({ id: "e", status: "nurture", modifiedAt: "2026-01-01T00:00:00Z" });
    const r = findStaleLeads([fresh, owner, mgr, none, inactive], now, sla);
    expect(r.map((x) => [x.record.id, x.daysSinceActivity, x.level])).toEqual([["b", 8, "owner"], ["c", 16, "manager"], ["d", null, "manager"]]);
  });
  it("high-value opportunity uses the shorter window", () => {
    const at = "2026-10-30T06:00:00Z"; // 6 days ago
    const r = findStaleOpportunities([opp({ id: "hv", amount: 10000, lastActivityAt: at }), opp({ id: "lv", amount: 100, lastActivityAt: at })], now, sla);
    expect(r.map((x) => x.record.id)).toEqual(["hv"]);
  });
});

describe("metrics", () => {
  it("rate and coverage", () => {
    expect(rate(1, 3)).toBe(0.3333);
    expect(rate(1, 0)).toBe(0);
    expect(coverage(0, 0)).toBe(1);
  });
  it("computeOverview", () => {
    const leads = [
      lead({ id: "L1", modifiedAt: "2026-11-04T00:00:00Z", status: "contacted" }),
      lead({ id: "L2", modifiedAt: "2026-11-04T00:00:00Z", status: "engaged" }),
      lead({ id: "L3", modifiedAt: "2026-11-04T00:00:00Z", status: "qualified", nextActionAt: "2026-11-01T00:00:00Z" }),
      lead({ id: "L4", status: "disqualified" }),
    ];
    const opps = [
      opp({ id: "O1", stage: "proposal", stageEnteredAt: "2026-11-01T06:00:00Z", lastActivityAt: "2026-11-04T00:00:00Z" }),
      opp({ id: "O2", stage: "proposal", stageEnteredAt: "2026-11-03T06:00:00Z", lastActivityAt: "2026-11-04T00:00:00Z" }),
      opp({ id: "O3", stage: "won" }),
      opp({ id: "O4", stage: "lost" }),
    ];
    const out = computeOverview({
      leads, opportunities: opps, now, sla,
      tasksByRecord: { "lead:L1": [task("2026-11-06T00:00:00Z")], "opportunity:O1": [task("2026-11-06T00:00:00Z")], "opportunity:O2": [task("2026-11-06T00:00:00Z")] },
    });
    expect(out.nextActionCoverage).toEqual({ leads: 0.6667, opportunities: 1 });
    expect(out.overdue.map((o) => [o.record.id, o.violation])).toEqual([["L2", "missing"], ["L3", "overdue"]]);
    expect(out.stageAging.find((s) => s.stage === "proposal")).toEqual({ stage: "proposal", count: 2, avgDays: 3 });
    expect(out.funnel).toEqual({ enriched: 4, qualified: 3, contacted: 2, engaged: 1, discovery: 4, won: 1, lost: 1 });
    expect(out.stale).toEqual([]);
  });
});

describe("mapping", () => {
  const zoho = {
    leadStatusValues: { new_enriched: "New / Enriched", contacted: "Contacted" },
    legacyLeadStatusMap: { "Follow-up": "contacted", "Lead Lost": null },
    stageValues: { won: "Commercials Accepted", proposal: "Proposal" },
    legacyStageMap: { "Open Deal Flow": null },
  };
  it("lead status both ways", () => {
    expect(canonicalLeadStatus("Contacted", zoho)).toBe("contacted");
    expect(canonicalLeadStatus("Follow-up", zoho)).toBe("contacted");
    expect(canonicalLeadStatus("Lead Lost", zoho)).toBeNull();
    expect(canonicalLeadStatus("Unknown", zoho)).toBeNull();
    expect(zohoLeadStatus("new_enriched", zoho)).toBe("New / Enriched");
    expect(() => zohoLeadStatus("nurture", zoho)).toThrow();
  });
  it("stage both ways", () => {
    expect(canonicalStage("Commercials Accepted", zoho)).toBe("won");
    expect(canonicalStage("Open Deal Flow", zoho)).toBeNull();
    expect(zohoStage("proposal", zoho)).toBe("Proposal");
  });
});

/** AC7 (§17.7, §6.2): a deal moves through the stages only on approved suggestions carrying stage-entry evidence. */
import { describe, expect, it } from "vitest";
import type { OpportunityStage } from "../../src/schemas/canonical.js";
import { makeEvent } from "../../src/util/envelope.js";
import { acceptance, seedDeal, type Harness } from "./harness.js";

async function suggest(h: Harness, oppId: string, to: OpportunityStage, evidence: string) {
  await h.deps.bus.publish(makeEvent(h.deps, {
    type: "opportunity.stage_candidate", source: "system", object: { type: "opportunity", id: oppId },
    key: `test:stg:${oppId}:${to}`, data: { opportunityId: oppId, to, evidence },
  }));
  await h.drain();
  const items = (await h.reviews("stage_suggestion")).filter((r) => r.record.id === oppId && r.payload.to === to);
  expect(items).toHaveLength(1);
  return items[0]!;
}

describe("AC7 stage movement with evidence", () => {
  it("walks discovery -> qualified -> demo -> proposal -> negotiation -> won through approved suggestions", async () => {
    const h = acceptance();
    const { opp } = seedDeal(h, {
      discovery: { problemStatement: "Manual reconciliation", useCase: "AP automation", timeline: "lt_30d", budgetSignal: "mentioned", stakeholders: ["CFO"] },
    });
    const stageOf = () => h.crm.opportunities.get(opp.id)!.stage;

    // A suggestion alone never moves the stage.
    const q = await suggest(h, opp.id, "qualified_opportunity", "Problem, use case, timeline and budget confirmed on the call");
    expect(stageOf()).toBe("discovery");
    expect([...h.crm.tasks.values()].some((t) => t.type === "stage_review" && t.linked.id === opp.id)).toBe(true);
    let res = await h.approve("rep_1", q.id);
    expect(res.statusCode, res.body).toBe(200);
    await h.drain();
    expect(stageOf()).toBe("qualified_opportunity");

    const dm = await suggest(h, opp.id, "demo_presentation", "Demo delivered to the CFO and AP lead");
    res = await h.approve("rep_1", dm.id);
    expect(res.statusCode, res.body).toBe(200);
    await h.drain();
    expect(stageOf()).toBe("demo_presentation");

    const p = await suggest(h, opp.id, "proposal", "Proposal sent on 2 March");
    res = await h.approve("rep_1", p.id, { edits: { amount: 50_000 } });
    expect(res.statusCode, res.body).toBe(200);
    await h.drain();
    expect(stageOf()).toBe("proposal");
    expect(h.crm.opportunities.get(opp.id)!.amount).toBe(50_000);

    const n = await suggest(h, opp.id, "negotiation", "Customer redlined the terms");
    res = await h.approve("rep_1", n.id);
    expect(res.statusCode, res.body).toBe(200);
    await h.drain();
    expect(stageOf()).toBe("negotiation");
    expect(h.crm.opportunities.get(opp.id)!.stageEvidence).toBe("Customer redlined the terms");

    // Won needs a manager.
    const w = await suggest(h, opp.id, "won", "Engagement letter signed");
    expect((await h.approve("rep_1", w.id)).statusCode).toBe(403);
    expect(stageOf()).toBe("negotiation");
    res = await h.approve("mgr_1", w.id);
    expect(res.statusCode, res.body).toBe(200);
    await h.drain();
    expect(stageOf()).toBe("won");

    // Every transition is audited as a human action with its evidence.
    const audit = await h.deps.stores.audit.forRecord({ type: "opportunity", id: opp.id }, 200);
    const moves = audit.filter((a) => a.action === "opportunity.transition_stage");
    expect(moves.map((a) => a.fields.stage?.after)).toEqual(expect.arrayContaining(["qualified_opportunity", "demo_presentation", "proposal", "negotiation", "won"]));
    for (const m of moves) expect(m.actorType).toBe("human");
    // The stage never moved outside an approval.
    expect(h.crm.callsTo("transitionStage").length).toBe(5);
  });

  it("an approval with missing evidence returns 422, leaves the stage unchanged and reopens the suggestion", async () => {
    const h = acceptance();
    const { opp } = seedDeal(h, { stage: "qualified_opportunity", discovery: { problemStatement: "x", stakeholders: ["CFO"] } });
    const p = await suggest(h, opp.id, "proposal", "Proposal sent");
    const res = await h.approve("rep_1", p.id);                           // no amount
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: "evidence_missing", missing: ["amount"] });
    expect(h.crm.opportunities.get(opp.id)!.stage).toBe("qualified_opportunity");
    const reopenedId = res.json().reopenedReviewId as string;
    const reopened = await h.deps.stores.reviews.get(reopenedId);
    expect(reopened!.status).toBe("pending");
    const ok = await h.approve("rep_1", reopenedId, { edits: { amount: 30_000 } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(h.crm.opportunities.get(opp.id)!.stage).toBe("proposal");
  });

  it("a backward move is refused and a Zoho-side stage change is only audited, never forced", async () => {
    const h = acceptance();
    const { opp } = seedDeal(h, { stage: "proposal", amount: 10_000, stageEvidence: "sent" });
    await h.deps.bus.publish(makeEvent(h.deps, {
      type: "opportunity.stage_candidate", source: "system", object: { type: "opportunity", id: opp.id },
      key: "test:back", data: { opportunityId: opp.id, to: "discovery", evidence: "?" },
    }));
    await h.drain();
    expect(await h.reviews("stage_suggestion")).toHaveLength(0);
    const r = await h.zoho("stage-changed", { id: opp.id, Stage: "Negotiation" });
    expect(r.statusCode).toBe(202);
    await h.drain();
    expect(h.crm.opportunities.get(opp.id)!.stage).toBe("proposal");
    expect(h.crm.callsTo("transitionStage")).toHaveLength(0);
  });
});

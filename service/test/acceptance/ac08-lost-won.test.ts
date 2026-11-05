/** AC8 (§17.8): a lost opportunity requires a reason; a won opportunity produces a handover checklist. */
import { describe, expect, it } from "vitest";
import { makeEvent } from "../../src/util/envelope.js";
import { acceptance, seedDeal, type Harness } from "./harness.js";

async function suggest(h: Harness, oppId: string, to: "won" | "lost", evidence: string) {
  await h.deps.bus.publish(makeEvent(h.deps, {
    type: "opportunity.stage_candidate", source: "system", object: { type: "opportunity", id: oppId },
    key: `test:stg:${oppId}:${to}`, data: { opportunityId: oppId, to, evidence },
  }));
  await h.drain();
  return (await h.reviews("stage_suggestion")).find((r) => r.record.id === oppId && r.payload.to === to)!;
}

describe("AC8 lost needs a reason; won gets a handover", () => {
  it("lost without a reason is refused (422); with a reason it moves to lost and schedules reactivation", async () => {
    const h = acceptance();
    const { opp } = seedDeal(h, { stage: "proposal", amount: 20_000, stageEvidence: "Proposal sent" });
    const s = await suggest(h, opp.id, "lost", "Customer went silent");
    const bad = await h.approve("mgr_1", s.id);
    expect(bad.statusCode).toBe(422);
    expect(bad.json().missing).toEqual(["lossReason"]);
    expect(h.crm.opportunities.get(opp.id)!.stage).toBe("proposal");

    const ok = await h.approve("mgr_1", bad.json().reopenedReviewId, { edits: { lossReason: "Price" } });
    expect(ok.statusCode, ok.body).toBe(200);
    await h.drain();
    const lost = h.crm.opportunities.get(opp.id)!;
    expect(lost.stage).toBe("lost");
    expect(lost.lossReason).toBe("Price");
    expect([...h.crm.tasks.values()].some((t) => t.linked.id === opp.id && t.type === "reactivation")).toBe(true);
  });

  it("a deal marked lost in Zoho without a reason gets a task for the owner to record it", async () => {
    const h = acceptance();
    const { opp } = seedDeal(h, { stage: "lost" });
    const r = await h.zoho("stage-changed", { id: opp.id, Stage: "Deal Lost" });
    expect(r.statusCode).toBe(202);
    await h.drain();
    const t = [...h.crm.tasks.values()].find((x) => x.linked.id === opp.id && x.type === "loss_reason");
    expect(t?.ownerId).toBe("rep_1");
  });

  it("won creates the handover checklist; delivery starts only after the handover is confirmed", async () => {
    const h = acceptance();
    const { opp } = seedDeal(h, { stage: "negotiation", amount: 80_000, stageEvidence: "Terms agreed", nextActionAt: "2026-03-04T05:30:00.000Z" });
    const w = await suggest(h, opp.id, "won", "Engagement letter signed");
    expect((await h.approve("mgr_1", w.id)).statusCode).toBe(200);
    await h.drain();
    const won = h.crm.opportunities.get(opp.id)!;
    expect(won.stage).toBe("won");
    expect(won.handoverStatus).toBe("pending");

    const [ho, ...more] = await h.reviews("handover");
    expect(more).toHaveLength(0);
    const checklist = ho!.payload.checklist as { item: string; done: boolean }[];
    expect(checklist.map((c) => c.item)).toEqual(h.config.policy.handoverChecklist);
    expect(checklist.every((c) => !c.done)).toBe(true);
    expect([...h.crm.tasks.values()].filter((t) => t.linked.id === opp.id && t.type === "handover").length).toBe(checklist.length);

    // Incomplete checklist: refused, still won.
    const partial = await h.approve("rep_1", ho!.id, { edits: { checklist: checklist.slice(0, 2).map((c) => ({ ...c, done: true })), receivingOwnerId: "rep_2" } });
    expect(partial.statusCode).toBe(422);
    expect(h.crm.opportunities.get(opp.id)!.stage).toBe("won");
    const noOwner = await h.approve("rep_1", ho!.id, { edits: { checklist: checklist.map((c) => ({ ...c, done: true })) } });
    expect(noOwner.statusCode).toBe(422);
    expect(h.crm.opportunities.get(opp.id)!.stage).toBe("won");

    const done = await h.approve("rep_1", ho!.id, { edits: { checklist: checklist.map((c) => ({ ...c, done: true })), receivingOwnerId: "rep_2" } });
    expect(done.statusCode, done.body).toBe(200);
    await h.drain();
    const delivered = h.crm.opportunities.get(opp.id)!;
    expect(delivered.stage).toBe("delivery_in_progress");
    expect(delivered.handoverStatus).toBe("confirmed");
    expect(delivered.handoverOwnerId).toBe("rep_2");
    expect([...h.crm.tasks.values()].filter((t) => t.linked.id === opp.id && t.type === "handover" && t.status === "open")).toHaveLength(0);

    // A duplicate won webhook afterwards does not restart the handover.
    await h.zoho("stage-changed", { id: opp.id, Stage: "Commercials Accepted" });
    await h.drain();
    expect(await h.reviews("handover")).toHaveLength(0);
  });
});

/** AC6 (§17.6, §9 step 7): low-confidence or commercially important extracted fields wait for human validation. */
import { describe, expect, it } from "vitest";
import type { DiscoveryExtractionLlmOutput } from "../../src/schemas/llm.js";
import { acceptance, deliver, DISCOVERY_SENTENCES, meeting, seedDeal } from "./harness.js";

const q = (i: number) => DISCOVERY_SENTENCES[i]!.text;

const extraction: DiscoveryExtractionLlmOutput = {
  fields: [
    { field: "problemStatement", value: "Invoice reconciliation is fully manual", confidence: "high", evidence: [{ quote: q(0) }] },
    { field: "budgetSignal", value: "mentioned", confidence: "high", evidence: [{ quote: q(3) }] },     // commercially important
    { field: "timeline", value: "lt_30d", confidence: "low", evidence: [{ quote: q(2) }] },             // low confidence
    { field: "useCase", value: "Hallucinated use case", confidence: "high", evidence: [{ quote: "never said this" }] }, // unverifiable
  ],
  summary: "Manual reconciliation; budget mentioned; wants something within a month.",
  actionItems: ["Send case study"],
  stageSignals: { proposalSent: false, demoDone: false, termsDiscussed: false, commitment: false, lostSignal: false },
};

async function setup(autoApplyMinConfidence?: "high") {
  const h = acceptance(autoApplyMinConfidence ? { config: { policy: { extraction: { autoApplyMinConfidence } } } } : {});
  const { opp, contact } = seedDeal(h, { discovery: { stakeholders: ["CFO"] } });
  h.llm.setResponder("discovery_extraction", () => extraction);
  h.fireflies.addMeeting(meeting("ff_v", [contact.email!]));
  await deliver(h, h.firefliesHook("ff_v"));
  const [item] = await h.reviews("discovery_facts");
  return { h, opp, item: item! };
}

describe("AC6 validation before write", () => {
  it("flags low-confidence and commercial fields, drops unverifiable ones, and writes nothing before approval", async () => {
    const { h, opp, item } = await setup();
    const fields = item.payload.fields as { field: string; requiresValidation: boolean }[];
    const byField = Object.fromEntries(fields.map((f) => [f.field, f.requiresValidation]));
    expect(byField).toEqual({ problemStatement: true, budgetSignal: true, timeline: true }); // policy: every fact reviewed in v1
    expect(item.payload.droppedFields).toEqual(["useCase"]);
    expect(h.crm.opportunities.get(opp.id)!.discovery).toEqual({ stakeholders: ["CFO"] });
    expect(h.crm.callsTo("updateOpportunity")).toHaveLength(0);
  });

  it("writes only the fields the human ticked (with edits), audited as a human action", async () => {
    const { h, opp, item } = await setup();
    const res = await h.approve("rep_1", item.id, {
      edits: { include: ["problemStatement", "budgetSignal"], fields: { budgetSignal: "confirmed" } },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().result.appliedFields).toEqual(["problemStatement", "budgetSignal"]);
    await h.drain();
    const d = h.crm.opportunities.get(opp.id)!.discovery;
    expect(d.problemStatement).toBe("Invoice reconciliation is fully manual");
    expect(d.budgetSignal).toBe("confirmed");
    expect(d.timeline).toBeUndefined();                       // not ticked: never written
    expect(d.useCase).toBeUndefined();
    expect(d.stakeholders).toEqual(["CFO"]);                  // existing value preserved

    const audit = await h.deps.stores.audit.forRecord({ type: "opportunity", id: opp.id }, 100);
    const factWrite = audit.find((a) => a.action === "opportunity.update" && "discovery.problemStatement" in a.fields)!;
    expect(factWrite).toBeTruthy();
    expect(factWrite.actorType).toBe("human");
    expect(factWrite.actorId).toBe("rep_1");
    expect(Object.keys(factWrite.fields)).toEqual(expect.arrayContaining(["discovery.budgetSignal", "discovery.problemStatement"]));
    expect(Object.keys(factWrite.fields).filter((k) => k.startsWith("discovery."))).toHaveLength(2);
    expect("discovery.timeline" in factWrite.fields).toBe(false);
    expect(audit.some((a) => a.action === "note.add" && a.actorType === "human")).toBe(true);
  });

  it("with auto-apply allowed for high confidence, only the low-confidence and commercial fields wait for a human", async () => {
    const { h, opp, item } = await setup("high");
    const flags = Object.fromEntries((item.payload.fields as { field: string; requiresValidation: boolean }[]).map((f) => [f.field, f.requiresValidation]));
    expect(flags).toEqual({ problemStatement: false, budgetSignal: true, timeline: true });
    expect(h.crm.callsTo("updateOpportunity")).toHaveLength(0);           // still nothing before approval
    const plain = await h.approve("rep_1", item.id);                         // nothing ticked
    expect(plain.statusCode, plain.body).toBe(200);
    expect(plain.json().result.appliedFields).toEqual(["problemStatement"]);
    const d = h.crm.opportunities.get(opp.id)!.discovery;
    expect(d.problemStatement).toBe("Invoice reconciliation is fully manual");
    expect(d.budgetSignal).toBeUndefined();
    expect(d.timeline).toBeUndefined();
  });

  it("with auto-apply allowed, ticking a commercial field writes it", async () => {
    const { h, opp, item } = await setup("high");
    const res = await h.approve("rep_1", item.id, { edits: { include: ["problemStatement", "budgetSignal"] } });
    expect(res.statusCode, res.body).toBe(200);
    expect(h.crm.opportunities.get(opp.id)!.discovery.budgetSignal).toBe("mentioned");
    expect(h.crm.opportunities.get(opp.id)!.discovery.timeline).toBeUndefined();
  });

  it("approving without ticking anything writes no validated fields", async () => {
    const { h, opp, item } = await setup();
    const res = await h.approve("rep_1", item.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().result.appliedFields).toEqual([]);
    expect(h.crm.opportunities.get(opp.id)!.discovery).toEqual({ stakeholders: ["CFO"] });
  });

  it("rejecting writes nothing; an invalid edited value is refused with 422 and the item stays pending", async () => {
    const { h, opp, item } = await setup();
    const bad = await h.approve("rep_1", item.id, { edits: { include: ["timeline"], fields: { timeline: "someday" } } });
    expect(bad.statusCode).toBe(422);
    expect((await h.deps.stores.reviews.get(item.id))!.status).toBe("pending");
    expect((await h.reject("rep_1", item.id, "wrong call")).statusCode).toBe(200);
    await h.drain();
    expect(h.crm.opportunities.get(opp.id)!.discovery).toEqual({ stakeholders: ["CFO"] });
    expect(h.crm.callsTo("updateOpportunity")).toHaveLength(0);
  });
});

import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { collectBatch, submitHeldBatch, type BatchesClient } from "../../src/research/batch.js";
import { ResearchLlmOutput } from "../../src/schemas/research.js";
import { triage, decideGate } from "../../src/core/gate.js";

describe("research via Batch API", () => {
  it("submits held leads with the app prompt, then imports answers through the gate without AI calls or enrichment", async () => {
    const t = setupEnrichment({});
    t.crm.addLead({ id: "B1", firstName: "Asha", lastName: "Rao", title: "CEO", company: "Acme", email: "asha@acme.com", country: "US" } as never);
    const lead = (await t.deps.crm.getLead("B1"))!;
    // A held Tier 0 record so the lead is on the held list.
    const gate = { ...decideGate({ lead, tier0: triage(lead, t.deps.config), cfg: t.deps.config, now: new Date() }), outcome: "hold" as const, reasons: ["insufficient_data"] };
    await t.deps.stores.research.create({ zohoLeadId: "B1", requestKey: "k1", reason: "backfill", day: "2026-11-20", status: "skipped", gate });
    const answer = await t.llm.structured({ task: "lead_research", system: "s", prompt: "Company: Acme\nPOC: Asha Rao, CEO", schema: ResearchLlmOutput });
    let sent: Array<{ custom_id: string; params: Record<string, unknown> }> = [];
    let status = "in_progress";
    const fake: BatchesClient = {
      async create(p) { sent = p.requests; return { id: "msgbatch_1" }; },
      async retrieve(id) { return { id, processing_status: status }; },
      async results() { return (async function* () { yield { custom_id: "B1", result: { type: "succeeded", message: { content: [{ type: "tool_use", name: "submit_output", input: answer }] } } }; })(); },
    };
    (t.deps as { batches?: BatchesClient }).batches = fake;
    (t.deps.env as Record<string, unknown>).ANTHROPIC_API_KEY = "test";
    const s = await submitHeldBatch(t.deps, 10);
    expect(s.submitted).toBe(1);
    expect(sent[0]!.custom_id).toBe("B1");
    expect(JSON.stringify(sent[0]!.params.tools)).toContain("web_search");
    expect(await submitHeldBatch(t.deps, 10)).toMatchObject({ submitted: 0, reason: "a batch is already running" });
    expect((await collectBatch(t.deps)).status).toBe("in_progress");
    status = "ended";
    const calls = t.llm.calls.length;
    const c = await collectBatch(t.deps);
    expect(c).toMatchObject({ status: "imported", imported: 1 });
    expect(t.llm.calls.length).toBe(calls);
    expect(await t.deps.stores.enrichment.forLead("B1")).toHaveLength(0);
    expect((await t.deps.stores.research.forLead("B1"))[0]!.model).toContain("(batch)");
    expect((await collectBatch(t.deps)).status).toBe("none");
  });
});

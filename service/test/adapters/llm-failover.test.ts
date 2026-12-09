import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AllKeysExhaustedError, createFailoverLlm, KeyState, llmKeyDefs, type SwitchEvent } from "../../src/adapters/llm/index.js";
import { TransientError, type KvStore, type LlmPort } from "../../src/ports/index.js";
import { collectBatch, submitHeldBatch, type BatchesClient } from "../../src/research/batch.js";
import { setupEnrichment } from "../enrichment/helpers.js";
import { triage, decideGate } from "../../src/core/gate.js";

const log = { info: () => {}, warn: () => {}, error: () => {} };
const credit400 = Object.assign(new Error('400 {"error":{"message":"Your credit balance is too low to access the Anthropic API."}}'), { status: 400 });
const limit400 = Object.assign(new Error('400 {"error":{"message":"You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC."}}'), { status: 400 });
const bad400 = Object.assign(new Error("400 invalid_request_error: bad field"), { status: 400 });

function kvStore(): KvStore & { m: Map<string, string> } {
  const m = new Map<string, string>();
  return { m, get: async (k) => m.get(k) ?? null, set: async (k, v) => { m.set(k, v); } };
}
const fake = (label: string, calls: string[], failWith?: () => unknown): LlmPort => ({
  available: true,
  structured: (async (a: { task: string; onUsage?: (u: unknown) => void }) => {
    calls.push(`${label}:${a.task}`);
    const e = failWith?.();
    if (e) throw e;
    a.onUsage?.({ inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, webSearches: 0, requests: 1, model: "m" });
    return label;
  }) as never,
});
const env = { ANTHROPIC_API_KEY: "a1", ANTHROPIC_API_KEY_2: "a2" };

function setup(fails: Record<string, (() => unknown) | undefined> = {}) {
  const kv = kvStore();
  const clock = { t: new Date("2026-11-10T10:00:00Z"), now() { return this.t; } };
  const calls: string[] = [];
  const switches: SwitchEvent[] = [];
  const keys = llmKeyDefs(env);
  const llm = createFailoverLlm({
    keys, state: new KeyState(() => kv, clock, keys.map((k) => k.label)),
    adapters: { "anthropic-1": fake("anthropic-1", calls, () => fails["anthropic-1"]?.()), "anthropic-2": fake("anthropic-2", calls, () => fails["anthropic-2"]?.()) },
    onSwitch: async (e) => { switches.push(e); },
  });
  const run = (task = "lead_research") => { const u: Array<{ key?: string }> = []; return llm.structured({ task, system: "", prompt: "", schema: z.string(), onUsage: (x) => u.push(x) }).then((r) => ({ r, key: u[0]?.key })); };
  return { kv, clock, calls, switches, run };
}

describe("LLM key failover", () => {
  it("switches to the next key on a credit error, retries the same call, records the label and alerts once", async () => {
    const t = setup({ "anthropic-1": () => credit400 });
    expect(await t.run()).toEqual({ r: "anthropic-2", key: "anthropic-2" });
    expect(t.calls).toEqual(["anthropic-1:lead_research", "anthropic-2:lead_research"]);
    expect(t.switches).toEqual([expect.objectContaining({ from: "anthropic-1", to: "anthropic-2" })]);
    expect(t.kv.m.get("llmkeys:out:anthropic-1")).toBe("2026-11-10T10:00:00.000Z");
    await t.run(); // exhausted key is skipped, no second alert
    expect(t.calls.slice(2)).toEqual(["anthropic-2:lead_research"]);
    expect(t.switches).toHaveLength(1);
  });

  it("does not switch on rate limits, 5xx or other 400s", async () => {
    for (const e of [new TransientError("429", 1000, 429), Object.assign(new Error("boom"), { status: 500 }), bad400]) {
      const t = setup({ "anthropic-1": () => e });
      await expect(t.run()).rejects.toBe(e);
      expect(t.calls).toEqual(["anthropic-1:lead_research"]);
      expect(t.kv.m.get("llmkeys:out:anthropic-1") ?? "").toBe("");
      expect(t.switches).toHaveLength(0);
    }
  });

  it("re-probes an exhausted key once after 24 h (recovered key clears its mark; a still-empty key is marked again)", async () => {
    const t = setup({ "anthropic-1": () => credit400 });
    await t.run();
    t.clock.t = new Date("2026-11-10T20:00:00Z");
    await t.run(); // 10 h later: still skipped
    expect(t.calls.filter((c) => c.startsWith("anthropic-1"))).toHaveLength(1);
    t.clock.t = new Date("2026-11-11T10:00:01Z");
    await t.run(); // probe fails, falls to key 2, mark refreshed, no new alert
    expect(t.calls.filter((c) => c.startsWith("anthropic-1"))).toHaveLength(2);
    expect(t.switches).toHaveLength(1);
    await t.run(); // not probed again the same day
    expect(t.calls.filter((c) => c.startsWith("anthropic-1"))).toHaveLength(2);
    // recovered: probe succeeds -> mark cleared
    const ok = setup();
    ok.kv.m.set("llmkeys:month", "2026-11"); ok.kv.m.set("llmkeys:out:anthropic-1", "2026-11-09T00:00:00.000Z");
    expect((await ok.run()).key).toBe("anthropic-1");
    expect(ok.kv.m.get("llmkeys:out:anthropic-1")).toBe("");
  });

  it("clears every mark on the 1st of the month", async () => {
    const t = setup({ "anthropic-1": () => credit400 });
    await t.run();
    t.clock.t = new Date("2026-11-30T23:00:00Z");
    expect(await new KeyState(() => t.kv, t.clock, ["anthropic-1"]).decide("anthropic-1")).toBe("probe"); // >24h but same month
    t.kv.m.set("llmkeys:out:anthropic-1", "2026-11-30T22:00:00.000Z");
    expect(await new KeyState(() => t.kv, t.clock, ["anthropic-1"]).decide("anthropic-1")).toBe("skip");
    t.clock.t = new Date("2026-12-01T00:05:00Z");
    expect(await new KeyState(() => t.kv, t.clock, ["anthropic-1"]).decide("anthropic-1")).toBe("ok");
  });

  it("fails with a clear error when every key is exhausted", async () => {
    const t = setup({ "anthropic-1": () => credit400, "anthropic-2": () => credit400 });
    await expect(t.run()).rejects.toThrow(/All LLM API keys are out of credit or at their spending limit/);
    await expect(t.run()).rejects.toBeInstanceOf(AllKeysExhaustedError); // all skipped now: no calls
    expect(t.calls).toHaveLength(2);
  });

  it("tells a spending limit (with the date it comes back) from no credit, and keeps that up to date on a re-probe", async () => {
    const t = setup({ "anthropic-1": () => credit400, "anthropic-2": () => limit400 });
    await expect(t.run()).rejects.toBeInstanceOf(AllKeysExhaustedError);
    expect(t.switches.map((e) => e.stop)).toEqual([{ kind: "credit" }, { kind: "limit", until: "2027-01-01T00:00:00.000Z" }]);
    const state = new KeyState(() => t.kv, t.clock, ["anthropic-1", "anthropic-2"]);
    expect((await state.status()).map((k) => k.stop)).toEqual([{ kind: "credit" }, { kind: "limit", until: "2027-01-01T00:00:00.000Z" }]);
    // A day later key 1 has a limit instead (someone set one): the probe records that.
    const u = setup({ "anthropic-1": () => limit400, "anthropic-2": () => limit400 });
    for (const [k, v] of t.kv.m) u.kv.m.set(k, v);
    u.clock.t = new Date("2026-11-11T10:00:01Z");
    await expect(u.run()).rejects.toBeInstanceOf(AllKeysExhaustedError);
    expect((await new KeyState(() => u.kv, u.clock, ["anthropic-1"]).status())[0]!.stop).toEqual({ kind: "limit", until: "2027-01-01T00:00:00.000Z" });
    // Cleared (credit added, or the retry button): no reason left behind.
    await state.clear("anthropic-2");
    expect((await state.status())[1]).toMatchObject({ exhaustedAt: null, stop: null });
  });

  it("words the alert by the reason", async () => {
    const { stopWords } = await import("../../src/adapters/llm/index.js");
    expect(stopWords({ kind: "credit" })).toBe("is out of credit");
    expect(stopWords({ kind: "limit", until: "2027-01-01T00:00:00.000Z" })).toBe("reached its spending limit (back on 2027-01-01)");
    expect(stopWords(undefined)).toBe("is out of credit");
  });
});

describe("batch submit failover", () => {
  it("resubmits on the next key after a credit error and collects with the submitting key", async () => {
    const t = setupEnrichment({});
    t.crm.addLead({ id: "B1", firstName: "Asha", lastName: "Rao", title: "CEO", company: "Acme", email: "asha@acme.com", country: "US" } as never);
    const lead = (await t.deps.crm.getLead("B1"))!;
    const gate = { ...decideGate({ lead, tier0: triage(lead, t.deps.config), cfg: t.deps.config, now: new Date() }), outcome: "hold" as const, reasons: ["insufficient_data"] };
    await t.deps.stores.research.create({ zohoLeadId: "B1", requestKey: "k1", reason: "backfill", day: "2026-11-20", status: "skipped", gate });
    const used: string[] = [];
    (t.deps as { batchClientFactory?: unknown }).batchClientFactory = (k: { label: string }): BatchesClient => ({
      async create() { used.push(`create:${k.label}`); if (k.label === "anthropic-1") throw credit400; return { id: "b2" }; },
      async retrieve(id) { used.push(`retrieve:${k.label}`); return { id, processing_status: "in_progress" }; },
      async results() { return (async function* () { /* none */ })(); },
    });
    Object.assign(t.deps.env as Record<string, unknown>, { ANTHROPIC_API_KEY: "a1", ANTHROPIC_API_KEY_2: "a2" });
    const s = await submitHeldBatch(t.deps, 10);
    expect(s).toMatchObject({ submitted: 1, batchId: "b2" });
    expect(used).toEqual(["create:anthropic-1", "create:anthropic-2"]);
    expect(await t.deps.stores.kv.get("llmkeys:out:anthropic-1")).toBeTruthy();
    expect((await collectBatch(t.deps)).status).toBe("in_progress");
    expect(used.at(-1)).toBe("retrieve:anthropic-2");
  });
});

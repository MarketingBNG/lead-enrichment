/** Monthly spend limit per AI API key: spend adds up, a key at its limit is skipped, an approved request raises the limit. */
import { describe, expect, it } from "vitest";
import { AiBudget } from "../../src/services/ai-budget.js";
import { AiBudgetError, runWithKeys } from "../../src/adapters/llm/failover.js";
import { KeyState } from "../../src/adapters/llm/keys.js";

function setup(limit = 20) {
  const m = new Map<string, string>();
  const kv = { get: async (k: string) => m.get(k) ?? null, set: async (k: string, v: string) => { m.set(k, v); } };
  let now = new Date("2026-12-03T10:00:00Z");
  const clock = { now: () => now };
  return { kv, clock, budget: new AiBudget(() => kv, clock as never, limit), setNow: (d: string) => { now = new Date(d); } };
}
const keys = [{ label: "anthropic-1", apiKey: "a" }, { label: "anthropic-2", apiKey: "b" }];

describe("AI key spend limit", () => {
  it("adds up spend per key and blocks the key at its limit; a new month starts at zero", async () => {
    const t = setup(20);
    await Promise.all([t.budget.add("anthropic-1", 12.5), t.budget.add("anthropic-1", 7.4)]);
    expect(await t.budget.spent("anthropic-1")).toBeCloseTo(19.9);
    expect(await t.budget.blocked("anthropic-1")).toBe(false);
    await t.budget.add("anthropic-1", 0.2);
    expect(await t.budget.blocked("anthropic-1")).toBe(true);
    expect(await t.budget.blocked("anthropic-2")).toBe(false);
    t.setNow("2027-01-01T00:10:00Z");
    expect(await t.budget.blocked("anthropic-1")).toBe(false);
  });

  it("a key at its limit is skipped; when every key is at its limit the call fails with AiBudgetError", async () => {
    const t = setup(20);
    const state = new KeyState(() => t.kv, t.clock as never, keys.map((k) => k.label));
    await t.budget.add("anthropic-1", 25);
    const used: string[] = [];
    await runWithKeys({ keys, state, task: "x", budget: t.budget }, async (k) => { used.push(k.label); return 1; });
    expect(used).toEqual(["anthropic-2"]);
    await t.budget.add("anthropic-2", 20);
    await expect(runWithKeys({ keys, state, task: "x", budget: t.budget }, async () => 1)).rejects.toBeInstanceOf(AiBudgetError);
    expect(await t.budget.allBlocked(keys.map((k) => k.label))).toBe(true);
  });

  it("an approved request raises that key's limit by the approved amount; a rejected one changes nothing", async () => {
    const t = setup(20);
    await t.budget.add("anthropic-1", 21);
    const r = await t.budget.createRequest({ label: "anthropic-1", amountUsd: 15, by: "u1", byName: "Asha" });
    const rej = await t.budget.createRequest({ label: "anthropic-2", amountUsd: 5, by: "u2" });
    expect((await t.budget.decide(rej.id, { decision: "reject", by: "admin" }))?.status).toBe("rejected");
    expect(await t.budget.limit("anthropic-2")).toBe(20);
    const ok = await t.budget.decide(r.id, { decision: "approve", by: "admin", amountUsd: 10 });
    // Raised from what is already spent ($21), so the $10 is really usable.
    expect(ok).toMatchObject({ status: "approved", amountUsd: 10, newLimitUsd: 31 });
    expect(await t.budget.blocked("anthropic-1")).toBe(false);
    expect(await t.budget.decide(r.id, { decision: "approve", by: "admin" })).toBeNull(); // decided once
  });

  it("an admin can set a key's limit directly", async () => {
    const t = setup(20);
    await t.budget.setLimit("anthropic-1", 75);
    expect((await t.budget.status(["anthropic-1", "anthropic-2"])).map((k) => k.limitUsd)).toEqual([75, 20]);
  });
});

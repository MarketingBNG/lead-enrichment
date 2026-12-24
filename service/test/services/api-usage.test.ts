import { beforeEach, describe, expect, it } from "vitest";
import { counted, kindOf, takeCounts, zohoCredits } from "../../src/util/api-usage.js";
import { apiUsage, apiUsageTick } from "../../src/services/api-usage.js";
import { makeTestDeps } from "../helpers/deps.js";

describe("api usage", () => {
  beforeEach(() => { takeCounts(); });
  it("knows what a Zoho call costs", () => {
    const q = (s: string) => zohoCredits("/coql", { select_query: s });
    expect([q("select id from Leads limit 0, 200"), q("select id from Leads limit 200, 1000"), q("select id from Leads limit 2000"), q("select id from Leads"), zohoCredits("/Leads/1")]).toEqual([1, 2, 3, 1, 1]);
    expect(kindOf("PUT", "/Leads/863422000036099106?x=1")).toBe("PUT /Leads/:id");
  });
  it("adds up over the day, counts refusals and calls at once, and warns once", async () => {
    const t = makeTestDeps(); const call = (status: number, remaining?: number) => counted("zoho", "GET /x", 1, async () => { await new Promise((r) => setTimeout(r, 5)); return status; }, (s) => ({ status: s, ...(remaining !== undefined ? { remaining } : {}) }));
    await Promise.all([call(200), call(429), call(200, 90_000)]); await apiUsageTick(t.deps); await call(429); await apiUsageTick(t.deps);
    expect((await apiUsage(t.deps))!.zoho).toMatchObject({ calls: 4, credits: 4, throttled: 2, atOnce: 3, remaining: 90_000, byKind: { "GET /x": 4 } });
    expect(t.notifier.notifications.filter((n) => /too many requests/.test(n.message)).length).toBe(1);
  });
  it("a failed call is counted and its error passes through", async () => { await expect(counted("ai", "m", 1, async () => { throw new Error("net"); }, () => ({ status: 0 }))).rejects.toThrow("net"); expect(takeCounts().ai.calls).toBe(1); });
  it("warns when Zoho's credits run low, quiet otherwise", async () => { const t = makeTestDeps(); await apiUsageTick(t.deps); expect(t.notifier.notifications).toEqual([]); await counted("zoho", "k", 1, async () => 1, () => ({ status: 200, remaining: 1000 })); await apiUsageTick(t.deps); expect(t.notifier.notifications.length).toBe(1); });
});

/** AI spend log: every AI call (and every batch answer) is logged, and the month's dollar figure reads from it. */
import { afterAll, describe, expect, it } from "vitest";
import { createDb, createPgStores, migrate, type Db } from "../../src/store/postgres/index.js";
import { fixedClock } from "../../src/util/clock.js";
import { sequentialIds } from "../../src/util/ids.js";
import type { AiSpendStore } from "../../src/ports/index.js";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { countsOf, recordAiSpend, withSpendLog } from "../../src/services/ai-spend.js";
import { monthSpend, monthUsage, usageUsd } from "../../src/research/spend-guard.js";
import { collectBatch, type BatchesClient } from "../../src/research/batch.js";
import { createMemoryAiSpendStore } from "../../src/store/memory/ai-spend.js";
import { ResearchLlmOutput } from "../../src/schemas/research.js";
import type { LlmPort, LlmUsage } from "../../src/ports/index.js";
import { z } from "zod";

const NOW = "2026-12-20T10:00:00.000Z";
const u = (o: Partial<LlmUsage> = {}): LlmUsage => ({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, webSearches: 0, requests: 1, ...o });
const counts = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, requests: 1 };

describe("withSpendLog", () => {
  it("logs each call's usage with its task, model and key, and still hands the usage to the caller", async () => {
    const t = setupEnrichment({ now: NOW });
    const inner: LlmPort = { available: true, async structured(a) { a.onUsage?.(u({ model: "claude-haiku-5-5", key: "second", outputTokens: 900 })); return a.schema.parse({ ok: true }); } };
    const llm = withSpendLog(inner, t.deps);
    let seen: LlmUsage | undefined;
    await llm.structured({ task: "brief", system: "s", prompt: "p", schema: z.object({ ok: z.boolean() }), onUsage: (x) => { seen = x; } });
    expect(seen?.outputTokens).toBe(900);
    expect(llm.available).toBe(true);
    expect(await t.deps.stores.aiSpend!.summary("2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"))
      .toEqual([{ task: "brief", model: "claude-haiku-5-5", batch: false, ...counts, outputTokens: 900, webSearches: 0 }]);
  });

  it("a failed call that was billed is logged too, and only once when the caller's own handler throws", async () => {
    const t = setupEnrichment({ now: NOW });
    // Like the Anthropic adapter: usage on success; when that throws, usage again from the failure path.
    const inner: LlmPort = {
      async structured(a) {
        const x = u({ model: "claude-haiku-5-5", inputTokens: 1000 });
        try { a.onUsage?.(x); } catch (e) { a.onUsage?.(x); throw e; }
        throw new Error("bad answer");
      },
    };
    const llm = withSpendLog(inner, t.deps);
    await expect(llm.structured({ task: "outreach_draft", system: "s", prompt: "p", schema: z.object({}), onUsage: () => { throw new Error("caller bug"); } })).rejects.toThrow();
    const rows = await t.deps.stores.aiSpend!.summary("2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ task: "outreach_draft", inputTokens: 1000, requests: 1 });
  });

  it("a key that fails after being billed, then the next key: both are logged", async () => {
    const t = setupEnrichment({ now: NOW });
    // Like the failover adapter: key A reports its partial usage from its failure path, key B its full usage.
    const inner: LlmPort = {
      async structured(a) {
        a.onUsage?.({ ...u({ model: "claude-haiku-5-5", inputTokens: 300 }), key: "first" });
        a.onUsage?.({ ...u({ model: "claude-haiku-5-5", inputTokens: 1000 }), key: "second" });
        return a.schema.parse({});
      },
    };
    let total = 0;
    await withSpendLog(inner, t.deps).structured({ task: "lead_research", system: "s", prompt: "p", schema: z.object({}), onUsage: (x) => { total += x.inputTokens; } });
    expect(total).toBe(1300);
    expect((await t.deps.stores.aiSpend!.summary("2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"))[0]).toMatchObject({ inputTokens: 1300, requests: 2 });
  });

  it("a broken log never breaks the AI call", async () => {
    const t = setupEnrichment({ now: NOW });
    t.deps.stores.aiSpend!.append = async () => { throw new Error("db down"); };
    const inner: LlmPort = { async structured(a) { a.onUsage?.(u({ model: "m" })); return a.schema.parse({}); } };
    await expect(withSpendLog(inner, t.deps).structured({ task: "brief", system: "s", prompt: "p", schema: z.object({}) })).resolves.toEqual({});
    await Promise.resolve();
    expect(t.log.lines.some((l) => JSON.stringify(l).includes("ai_spend_log_failed"))).toBe(true);
  });
});

const pgUrl = process.env.TEST_DATABASE_URL;
let pgDb: Db | undefined;
afterAll(async () => { await pgDb?.$disconnect(); });
const stores: Array<[string, () => Promise<AiSpendStore>]> = [["memory", async () => createMemoryAiSpendStore()]];
if (pgUrl) stores.push(["postgres", async () => {
  if (!pgDb) { await migrate(pgUrl); pgDb = createDb(pgUrl); }
  await pgDb.$executeRawUnsafe("TRUNCATE ai_spend RESTART IDENTITY");
  return createPgStores(pgDb, fixedClock(NOW), sequentialIds()).aiSpend!;
}]);

describe.each(stores)("spend log store (%s)", (_name, make) => {
  it("sums by task, model and batch inside the range; a batch answer is logged once; old rows are pruned", { timeout: 120_000 }, async () => {
    const s = await make();
    expect(await s.firstAt()).toBeNull();
    expect(await s.summary("2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z")).toEqual([]);
    const e = (at: string, o: Record<string, unknown> = {}) => ({ at, task: "lead_research", model: "m", batch: false, ...counts, webSearches: 1, ...o });
    await s.append(e("2026-11-30T23:59:59.000Z"));
    await s.append(e("2026-12-01T00:00:00.000Z"));
    await s.append(e("2026-12-05T00:00:00.000Z"));
    await s.append(e("2026-12-06T00:00:00.000Z", { task: "lead_research_batch", batch: true, ref: "batch:b1:L1" }));
    await s.append(e("2026-12-07T00:00:00.000Z", { task: "lead_research_batch", batch: true, ref: "batch:b1:L1" }));
    const sum = await s.summary("2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z");
    expect(sum).toEqual(expect.arrayContaining([
      expect.objectContaining({ task: "lead_research", batch: false, webSearches: 2, requests: 2 }),
      expect.objectContaining({ task: "lead_research_batch", batch: true, webSearches: 1, requests: 1 }),
    ]));
    expect(await s.firstAt()).toBe("2026-11-30T23:59:59.000Z");
    expect(await s.prune("2026-12-01T00:00:00.000Z")).toBe(1);
    expect(await s.firstAt()).toBe("2026-12-01T00:00:00.000Z");
  });
});

describe("dollars", () => {
  it("batch tokens are half price; web searches are not discounted", () => {
    const live = { ...u({ outputTokens: 1_000_000, webSearches: 100 }), model: "claude-haiku-5-5" };
    expect(usageUsd(live)).toBeCloseTo(0.5 + 1);
    expect(usageUsd({ ...live, batch: true })).toBeCloseTo(0.25 + 1);
  });

  it("countsOf reads Anthropic's usage block", () => {
    expect(countsOf({ input_tokens: 5, cache_read_input_tokens: 6, cache_creation_input_tokens: 7, output_tokens: 8, server_tool_use: { web_search_requests: 3 } }))
      .toEqual({ inputTokens: 5, cacheReadTokens: 6, cacheWriteTokens: 7, outputTokens: 8, webSearches: 3, requests: 1 });
    expect(countsOf(undefined)).toEqual({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, webSearches: 0, requests: 1 });
  });
});

describe("the month's figure", () => {
  /** $1 = 100 web searches. */
  const research = (t: ReturnType<typeof setupEnrichment>, perRange: (from: string, to: string) => number) => {
    const real = t.deps.stores.research.overview.bind(t.deps.stores.research);
    const calls: Array<[string, string]> = [];
    t.deps.stores.research.overview = async (a, b, c) => {
      calls.push([a, b]);
      return { ...(await real(a, b, c)), usage: [{ ...u({ webSearches: perRange(a, b) * 100 }), model: "claude-haiku-5-5" }] };
    };
    return calls;
  };
  const log = (t: ReturnType<typeof setupEnrichment>, at: string, task: string, usd: number, batch = false) =>
    t.deps.stores.aiSpend!.append({ at, task, model: "claude-haiku-5-5", batch, ...counts, webSearches: usd * 100 });

  it("nothing logged yet: the research runs' own usage, as before", async () => {
    const t = setupEnrichment({ now: NOW });
    research(t, () => 40);
    const m = await monthUsage(t.deps);
    expect(m.byFeature).toEqual([{ feature: "research", usd: 40 }]);
    expect(m.logSince).toBeNull();
  });

  it("log started this month: research runs before it, the log after it, so nothing is counted twice", async () => {
    const t = setupEnrichment({ now: NOW });
    const calls = research(t, () => 30);
    await log(t, "2026-12-10T00:00:00.000Z", "lead_research", 20);
    await log(t, "2026-12-11T00:00:00.000Z", "lead_research_batch", 5, true);
    await log(t, "2026-12-12T00:00:00.000Z", "brief", 2);
    await log(t, "2026-12-12T00:00:00.000Z", "lead_factcheck_strong", 1);
    await log(t, "2026-12-13T00:00:00.000Z", "discovery_extraction", 1);
    await log(t, "2026-12-13T00:00:00.000Z", "something_new", 1);
    const m = await monthUsage(t.deps);
    expect(calls).toEqual([["2026-12-01T00:00:00.000Z", "2026-12-10T00:00:00.000Z"]]);
    expect(m.byFeature).toEqual([
      { feature: "research", usd: 50 }, { feature: "batch", usd: 5 }, { feature: "brief", usd: 2 },
      { feature: "factcheck", usd: 1 }, { feature: "callNotes", usd: 1 }, { feature: "other", usd: 1 },
    ]);
    expect(m.logSince).toBe("2026-12-10T00:00:00.000Z");
    expect((await monthSpend(t.deps)).aiUsd).toBe(60);
  });

  it("log older than the month: the log only, research runs are not read", async () => {
    const t = setupEnrichment({ now: NOW });
    const calls = research(t, () => 999);
    await log(t, "2026-11-15T00:00:00.000Z", "lead_research", 70);
    await log(t, "2026-12-02T00:00:00.000Z", "outreach_draft", 3);
    const m = await monthUsage(t.deps);
    expect(calls).toEqual([]);
    expect(m.byFeature).toEqual([{ feature: "draft", usd: 3 }]);
    expect(m.logSince).toBeNull();
  });

  it("the Overview shows where the money went", async () => {
    const t = setupEnrichment({ now: NOW });
    await log(t, "2026-12-02T00:00:00.000Z", "brief", 4);
    const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
    const login = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "mgr_1" } });
    const cookies = { [SESSION_COOKIE]: login.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    const spend = (await app.inject({ method: "GET", url: "/api/overview", cookies })).json().spend;
    expect(spend).toMatchObject({ aiUsd: 4, byFeature: [{ feature: "brief", usd: 4 }] });
  });
});

describe("batch answers", () => {
  it("each answer is logged at half price, billed even when it is not usable", async () => {
    const t = setupEnrichment({ now: NOW });
    const answer = await t.llm.structured({ task: "lead_research", system: "s", prompt: "Company: Acme\nPOC: Asha Rao, CEO", schema: ResearchLlmOutput });
    const usage = { input_tokens: 10_000, output_tokens: 2000, server_tool_use: { web_search_requests: 4 } };
    const fake: BatchesClient = {
      async create() { return { id: "msgbatch_9" }; },
      async retrieve(id) { return { id, processing_status: "ended" }; },
      async results() {
        return (async function* () {
          yield { custom_id: "L1", result: { type: "succeeded", message: { content: [{ type: "tool_use", name: "submit_output", input: answer }], usage } } };
          yield { custom_id: "L2", result: { type: "succeeded", message: { stop_reason: "end_turn", content: [{ type: "text" }], usage } } };
          yield { custom_id: "L3", result: { type: "errored" } };
        })();
      },
    };
    (t.deps as { batches?: BatchesClient }).batches = fake;
    (t.deps.env as Record<string, unknown>).ANTHROPIC_API_KEY = "test";
    await t.deps.stores.kv.set("research:batch:current", JSON.stringify({ batchId: "msgbatch_9", model: "claude-haiku-5-5", ids: ["L1", "L2", "L3"], submittedAt: NOW }));
    await collectBatch(t.deps);
    const rows = await t.deps.stores.aiSpend!.summary("2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z");
    expect(rows).toEqual([{ task: "lead_research_batch", model: "claude-haiku-5-5", batch: true, inputTokens: 20_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 4000, webSearches: 8, requests: 2 }]);
    // The same answers read again (a crash before the batch was cleared) are not counted twice.
    await recordAiSpend(t.deps, { task: "lead_research_batch", model: "claude-haiku-5-5", batch: true, ref: "batch:msgbatch_9:L1", ...countsOf(usage) });
    expect((await t.deps.stores.aiSpend!.summary("2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"))[0]!.requests).toBe(2);
  });
});

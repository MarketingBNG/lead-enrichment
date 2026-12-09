import { describe, it, expect } from "vitest";
import { z } from "zod";
import { createGeminiLlm, extractJson, sourcesOf, usageOf } from "../../src/adapters/llm/gemini.js";
import { TransientError } from "../../src/ports/index.js";

const Out = z.object({ results: z.array(z.object({ id: z.string(), verdict: z.enum(["confirmed", "contradicted", "unverified"]) })) });
const answer = (text: string, extra: object = {}) => ({
  candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP", groundingMetadata: { webSearchQueries: ["a", "b"], groundingChunks: [{ web: { uri: "https://x.test/1", title: "X" } }, { web: { uri: "https://x.test/1", title: "X" } }, { web: { uri: "https://y.test/2", title: "Y" } }] } }],
  usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 300, cachedContentTokenCount: 20 }, modelVersion: "gemini-4-hydrogen", ...extra,
});
const fakeFetch = (replies: Array<{ status?: number; body: unknown }>, seen: Array<{ url: string; body: any; key: string | null }> = []) =>
  (async (url: any, init: any) => {
    seen.push({ url: String(url), body: JSON.parse(init.body), key: init.headers["x-goog-api-key"] ?? null });
    const r = replies.shift()!;
    return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;

describe("Gemini LlmPort", () => {
  it("extracts JSON from prose and code fences, including braces inside strings", () => {
    expect(extractJson("Here you go:\n```json\n{\"a\":\"}{\",\"b\":{\"c\":1}}\n```")).toEqual({ a: "}{", b: { c: 1 } });
    expect(() => extractJson("no json")).toThrow();
    expect(() => extractJson("{\"a\":")).toThrow(/cut off/);
  });

  it("answers, turns on Google Search only when asked, and reports usage and sources", async () => {
    const seen: any[] = [];
    const llm = createGeminiLlm({ apiKey: "K", model: "gemini-4-hydrogen", fetch: fakeFetch([{ body: answer("{\"results\":[{\"id\":\"t0\",\"verdict\":\"confirmed\"}]}") }], seen) });
    let usage: any, sources: any;
    const out = await llm.structured({ task: "lead_factcheck", system: "S", prompt: "P", schema: Out, webSearch: { maxUses: 3 }, onUsage: (u) => { usage = u; }, onSources: (s: any) => { sources = s; } } as any);
    expect(out.results[0]!.verdict).toBe("confirmed");
    expect(seen[0].url).toContain("/models/gemini-4-hydrogen:generateContent");
    expect(seen[0].key).toBe("K");
    expect(seen[0].body.tools).toEqual([{ google_search: {} }]);
    expect(seen[0].body.system_instruction.parts[0].text).toBe("S");
    // thinking tokens are billed as output; cached input is split out
    expect(usage).toMatchObject({ inputTokens: 80, cacheReadTokens: 20, outputTokens: 350, webSearches: 2, requests: 1, key: "gemini" });
    expect(sources).toEqual([{ url: "https://x.test/1", title: "X" }, { url: "https://y.test/2", title: "Y" }]);
    const plain = fakeFetch([{ body: answer("{\"results\":[]}") }], seen);
    await createGeminiLlm({ apiKey: "K", model: "m", fetch: plain }).structured({ task: "t", system: "S", prompt: "P", schema: Out });
    expect(seen[1].body.tools).toBeUndefined();
  });

  it("retries once with the error fed back, then gives up with a validation error", async () => {
    const seen: any[] = [];
    const llm = createGeminiLlm({ apiKey: "K", model: "m", fetch: fakeFetch([{ body: answer("{\"results\":[{\"id\":\"t0\",\"verdict\":\"maybe\"}]}") }, { body: answer("{\"results\":[{\"id\":\"t0\",\"verdict\":\"unverified\"}]}") }], seen) });
    const out = await llm.structured({ task: "t", system: "S", prompt: "P", schema: Out });
    expect(out.results[0]!.verdict).toBe("unverified");
    expect(seen).toHaveLength(2);
    expect(seen[1].body.contents).toHaveLength(3);
    const bad = createGeminiLlm({ apiKey: "K", model: "m", fetch: fakeFetch([{ body: answer("nonsense") }, { body: answer("still nonsense") }]) });
    let usage: any;
    await expect(bad.structured({ task: "t", system: "S", prompt: "P", schema: Out, onUsage: (u) => { usage = u; } })).rejects.toMatchObject({ name: "LlmValidationError" });
    expect(usage.requests).toBe(2); // both attempts are billed and reported
  });

  it("keeps the pages read across a retry (the retry does not search again)", async () => {
    const noSearch = { candidates: [{ content: { parts: [{ text: "{\"results\":[]}" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 5, cachedContentTokenCount: 20 } };
    let sources: any, usage: any;
    const llm = createGeminiLlm({ apiKey: "K", model: "m", fetch: fakeFetch([{ body: answer("{\"results\":[{\"id\":\"t0\",\"verdict\":\"maybe\"}]}") }, { body: noSearch }]) });
    await llm.structured({ task: "t", system: "S", prompt: "P", schema: Out, webSearch: { maxUses: 3 }, onUsage: (u) => { usage = u; }, onSources: (s: any) => { sources = s; } } as any);
    expect(sources.map((s: any) => s.url)).toEqual(["https://x.test/1", "https://y.test/2"]);
    expect(usage).toMatchObject({ requests: 2, cacheReadTokens: 40, webSearches: 2 });
  });

  it("usage already billed is reported even when the retry fails", async () => {
    let usage: any;
    const llm = createGeminiLlm({ apiKey: "K", model: "m", fetch: fakeFetch([{ body: answer("nonsense") }, { status: 503, body: "busy" }]) });
    await expect(llm.structured({ task: "t", system: "S", prompt: "P", schema: Out, onUsage: (u) => { usage = u; } })).rejects.toBeInstanceOf(TransientError);
    expect(usage).toMatchObject({ requests: 1, outputTokens: 350 });
  });

  it("search-result tokens count as input", () => {
    expect(usageOf({ usageMetadata: { promptTokenCount: 100, toolUsePromptTokenCount: 900 } }, "m").inputTokens).toBe(1000);
  });

  it("429 and 5xx are transient (retried later); other errors are not", async () => {
    for (const status of [429, 503]) {
      const llm = createGeminiLlm({ apiKey: "K", model: "m", fetch: fakeFetch([{ status, body: "busy" }]) });
      await expect(llm.structured({ task: "t", system: "S", prompt: "P", schema: Out })).rejects.toBeInstanceOf(TransientError);
    }
    const llm = createGeminiLlm({ apiKey: "K", model: "m", fetch: fakeFetch([{ status: 400, body: "bad" }]) });
    await expect(llm.structured({ task: "t", system: "S", prompt: "P", schema: Out })).rejects.not.toBeInstanceOf(TransientError);
  });

  it("an empty or blocked answer is not accepted", async () => {
    const blocked = createGeminiLlm({ apiKey: "K", model: "m", fetch: fakeFetch([{ body: { promptFeedback: { blockReason: "SAFETY" } } }]) });
    await expect(blocked.structured({ task: "t", system: "S", prompt: "P", schema: Out })).rejects.toThrow(/blocked/);
  });

  it("helpers cope with a response with no metadata", () => {
    expect(usageOf({}, "m")).toMatchObject({ inputTokens: 0, outputTokens: 0, webSearches: 0, model: "m" });
    expect(sourcesOf({})).toEqual([]);
  });
});

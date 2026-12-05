import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createAnthropicLlm, LlmValidationError } from "../../../src/adapters/llm/index.js";
import { TransientError, type LlmUsage } from "../../../src/ports/index.js";
import { testLogger } from "../../helpers/deps.js";

const schema = z.object({ ok: z.boolean() });
type Req = Anthropic.MessageCreateParamsNonStreaming;

function msg(stop: Anthropic.Message["stop_reason"], content: unknown[], usage: Partial<Anthropic.Usage> = {}): Anthropic.Message {
  return {
    id: "m", type: "message", role: "assistant", model: "x", stop_reason: stop, stop_sequence: null, content: content as Anthropic.ContentBlock[],
    usage: { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: { web_search_requests: 1 }, service_tier: null, ...usage } as Anthropic.Usage,
  };
}
const submit = { type: "tool_use", id: "t1", name: "submit_output", input: { ok: true } };

function scripted(responses: (Anthropic.Message | Error)[]) {
  const calls: Req[] = [];
  const create = async (p: Req) => {
    calls.push(structuredClone(p));
    const r = responses.shift();
    if (!r) throw new Error("no more responses");
    if (r instanceof Error) throw r;
    return r;
  };
  return { calls, factory: () => ({ messages: { create } }) };
}

describe("anthropic structured() with web search", () => {
  it("adds the web_search tool with max_uses and never forces tool choice", async () => {
    const s = scripted([msg("tool_use", [submit])]);
    const llm = createAnthropicLlm({ apiKey: "k", model: "claude-haiku-4-5", log: testLogger(), clientFactory: s.factory as never });
    await llm.structured({ task: "lead_research", system: "s", prompt: "p", schema, webSearch: { maxUses: 3, blockedDomains: ["x.com"] } });
    const req = s.calls[0]!;
    expect(req.tools?.[0]).toMatchObject({ type: "web_search_20250305", name: "web_search", max_uses: 3, blocked_domains: ["x.com"] });
    expect(req.tools?.[1]).toMatchObject({ name: "submit_output" });
    expect(req.tool_choice).toEqual({ type: "auto" });
  });

  it("continues on pause_turn with the content unchanged and sums usage", async () => {
    const paused = [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "acme" } }, { type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", url: "u", title: "t", encrypted_content: "ENC", page_age: null }] }];
    const s = scripted([msg("pause_turn", paused), msg("tool_use", [submit])]);
    let usage: LlmUsage | undefined;
    const llm = createAnthropicLlm({ apiKey: "k", model: "claude-sonnet-5-5", log: testLogger(), clientFactory: s.factory as never });
    expect(await llm.structured({ task: "lead_research", system: "s", prompt: "p", schema, webSearch: { maxUses: 3 }, onUsage: (u) => { usage = u; } })).toEqual({ ok: true });
    expect(s.calls).toHaveLength(2);
    expect(s.calls[1]!.messages.at(-1)).toEqual({ role: "assistant", content: paused });
    expect(s.calls[1]!.tools).toEqual(s.calls[0]!.tools);
    expect(usage).toMatchObject({ requests: 2, inputTokens: 200, outputTokens: 20, webSearches: 2, model: "claude-sonnet-5-5" });
  });

  it("gives up after maxContinuations pause_turns", async () => {
    const s = scripted([msg("pause_turn", []), msg("pause_turn", []), msg("pause_turn", [])]);
    const llm = createAnthropicLlm({ apiKey: "k", model: "claude-sonnet-5-5", log: testLogger(), clientFactory: s.factory as never, maxContinuations: 2 });
    await expect(llm.structured({ task: "lead_research", system: "s", prompt: "p", schema, webSearch: { maxUses: 3 } })).rejects.toBeInstanceOf(LlmValidationError);
  });

  it("maps a rate limit to TransientError(429)", async () => {
    const err = new Anthropic.RateLimitError(429, { type: "error", error: { type: "rate_limit_error", message: "slow down" } }, "slow down", new Headers({ "retry-after": "7" }));
    const s = scripted([err]);
    const llm = createAnthropicLlm({ apiKey: "k", model: "claude-sonnet-5-5", log: testLogger(), clientFactory: s.factory as never });
    const e = await llm.structured({ task: "lead_research", system: "s", prompt: "p", schema }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TransientError);
    expect(e).toMatchObject({ httpStatus: 429, retryAfterMs: 7000 });
  });

  it("uses the per-task model and leaves other requests unchanged", async () => {
    const s = scripted([msg("tool_use", [submit]), msg("tool_use", [submit])]);
    const llm = createAnthropicLlm({ apiKey: "k", model: "claude-sonnet-5-5", log: testLogger(), clientFactory: s.factory as never, taskModels: { lead_research: "claude-opus-5-5" } });
    await llm.structured({ task: "lead_research", system: "s", prompt: "p", schema, webSearch: { maxUses: 2 } });
    await llm.structured({ task: "brief", system: "s", prompt: "p", schema });
    expect(s.calls[0]!.model).toBe("claude-opus-5-5");
    expect(s.calls[1]!.model).toBe("claude-sonnet-5-5");
    expect(s.calls[1]!.tools).toHaveLength(1);
    expect(s.calls[1]!.system).not.toContain("web_search");
  });
});

describe("anthropic structured() failOnTruncate", () => {
  it("throws LlmTruncatedError at once (no built-in retry) when the answer stops at max_tokens", async () => {
    const s = scripted([msg("max_tokens", [{ type: "text", text: "partial" }]), msg("tool_use", [submit])]);
    const llm = createAnthropicLlm({ apiKey: "k", model: "claude-sonnet-5-5", log: testLogger(), clientFactory: s.factory as never });
    await expect(llm.structured({ task: "lead_research", system: "s", prompt: "p", schema, maxTokens: 16000, failOnTruncate: true })).rejects.toMatchObject({ truncated: true });
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.max_tokens).toBe(16000);
  });

  it("an invalid half-written tool call at max_tokens is also a truncation", async () => {
    const s = scripted([msg("max_tokens", [{ type: "tool_use", id: "t1", name: "submit_output", input: {} }])]);
    const llm = createAnthropicLlm({ apiKey: "k", model: "claude-sonnet-5-5", log: testLogger(), clientFactory: s.factory as never });
    await expect(llm.structured({ task: "lead_research", system: "s", prompt: "p", schema, failOnTruncate: true })).rejects.toMatchObject({ truncated: true });
  });
});

describe("anthropic structured() repair before a paid retry", () => {
  const bad = { type: "tool_use", id: "t1", name: "submit_output", input: { wrap: { ok: true } } };
  const unwrap = (i: unknown) => (i as { wrap?: { ok: boolean } }).wrap ?? null;

  it("uses the repaired answer and does not ask again", async () => {
    const s = scripted([msg("tool_use", [bad])]);
    let usage: LlmUsage | undefined;
    const llm = createAnthropicLlm({ apiKey: "k", model: "claude-haiku-4-5", log: testLogger(), clientFactory: s.factory as never });
    expect(await llm.structured({ task: "lead_research", system: "s", prompt: "p", schema, repair: unwrap, onUsage: (u) => { usage = u; } })).toEqual({ ok: true });
    expect(s.calls).toHaveLength(1);
    expect(usage).toMatchObject({ requests: 1 });
  });

  it("asks again when the repair returns nothing, an invalid answer, or throws", async () => {
    for (const repair of [() => null, () => ({ ok: "yes" }) as never, () => { throw new Error("boom"); }]) {
      const s = scripted([msg("tool_use", [bad]), msg("tool_use", [submit])]);
      const llm = createAnthropicLlm({ apiKey: "k", model: "claude-haiku-4-5", log: testLogger(), clientFactory: s.factory as never });
      expect(await llm.structured({ task: "lead_research", system: "s", prompt: "p", schema, repair })).toEqual({ ok: true });
      expect(s.calls).toHaveLength(2);
    }
  });

  it("does not repair a valid answer or a cut-off one", async () => {
    let called = 0;
    const repair = (i: unknown) => { called++; return unwrap(i); };
    const s = scripted([msg("tool_use", [submit])]);
    const llm = createAnthropicLlm({ apiKey: "k", model: "claude-haiku-4-5", log: testLogger(), clientFactory: s.factory as never });
    await llm.structured({ task: "lead_research", system: "s", prompt: "p", schema, repair });
    const cut = scripted([msg("max_tokens", [bad]), msg("tool_use", [submit])]);
    const llm2 = createAnthropicLlm({ apiKey: "k", model: "claude-haiku-4-5", log: testLogger(), clientFactory: cut.factory as never });
    expect(await llm2.structured({ task: "lead_research", system: "s", prompt: "p", schema, repair })).toEqual({ ok: true });
    expect(cut.calls).toHaveLength(2);
    expect(called).toBe(0);
  });
});

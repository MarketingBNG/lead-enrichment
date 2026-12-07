import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { zodToJsonSchema } from "../../src/adapters/llm/zod-to-json.js";
import { fromStrictInput, pickSchema, toStrictSchema } from "../../src/adapters/llm/strict-schema.js";
import { fillIn, FILL_TOOL, RESEARCH_FILL_PARTS } from "../../src/adapters/llm/fill-in.js";
import { createAnthropicLlm } from "../../src/adapters/llm/index.js";
import { ResearchLlmOutput } from "../../src/schemas/research.js";
import type { LlmUsage } from "../../src/ports/index.js";
import { testLogger } from "../helpers/deps.js";

type Req = Anthropic.MessageCreateParamsNonStreaming;
const plain = zodToJsonSchema(ResearchLlmOutput as unknown as z.ZodTypeAny);

function walk(s: unknown, f: (o: Record<string, unknown>, required: boolean) => void, required = true): void {
  if (!s || typeof s !== "object") return;
  const o = s as Record<string, unknown>;
  f(o, required);
  const props = o.properties as Record<string, unknown> | undefined;
  if (props) for (const [k, v] of Object.entries(props)) walk(v, f, ((o.required as string[] | undefined) ?? []).includes(k));
  if (o.items) walk(o.items, f);
  if (Array.isArray(o.anyOf)) o.anyOf.forEach((x) => walk(x, f));
}

describe("strict wire schema", () => {
  it("has no null, no optional field, no limits, and closed objects", () => {
    for (const part of RESEARCH_FILL_PARTS) {
      const s = toStrictSchema(pickSchema(plain, part));
      walk(s, (o, required) => {
        expect(required).toBe(true);
        expect(o.anyOf).toBeUndefined();
        expect(Array.isArray(o.type)).toBe(false);
        for (const k of ["maxLength", "minLength", "maxItems", "minimum", "maximum"]) expect(o[k]).toBeUndefined();
        if (o.type === "object") expect(o.additionalProperties).toBe(false);
      });
    }
  });

  it("the parts cover the whole answer, each section once", () => {
    expect(RESEARCH_FILL_PARTS.flat().sort()).toEqual(Object.keys(ResearchLlmOutput.shape).sort());
  });

  // The API refuses a strict form that is too large ("compiled grammar is too large"): the whole research form fails, each part
  // below compiled on 5 Dec 2026 (about 40 text fields is the ceiling). A new field must not quietly push a part over it.
  it("each part stays within the size that compiled on the API", () => {
    for (const part of RESEARCH_FILL_PARTS) {
      let fields = 0, strings = 0;
      walk(toStrictSchema(pickSchema(plain, part)), (o) => {
        if (o.type === "string") strings++;
        if (o.properties) fields += Object.keys(o.properties as object).length;
      });
      expect(fields, part.join(",")).toBeLessThanOrEqual(39);
      expect(strings, part.join(",")).toBeLessThanOrEqual(31);
    }
  });

  it("blanks become null only where the real schema allows null", () => {
    const s = zodToJsonSchema(z.object({
      a: z.string().nullable(), b: z.string(), n: z.number().nullable(), m: z.number(),
      e: z.enum(["x", "unknown"]).nullable(), f: z.enum(["x", "y"]).nullable(), l: z.array(z.string()).nullable(),
      o: z.object({ t: z.string().nullable() }).nullable().optional(),
    }) as unknown as z.ZodTypeAny);
    const wire = toStrictSchema(s) as { properties: Record<string, { enum?: unknown[]; description?: string }> };
    expect(wire.properties.f!.enum).toEqual(["x", "y", ""]);
    expect(wire.properties.e!.enum).toEqual(["x", "unknown"]);
    expect(wire.properties.a!.description).toContain('""');
    expect(fromStrictInput({ a: " ", b: "", n: 0, m: 0, e: "unknown", f: "", l: [], o: { t: "" } }, s))
      .toEqual({ a: null, b: "", n: null, m: 0, e: "unknown", f: null, l: [], o: { t: null } });
    expect(fromStrictInput({ a: "v", n: 5, f: "x" }, s)).toEqual({ a: "v", n: 5, f: "x" });
  });

  it("keeps a __proto__ key as a plain key", () => {
    const s = zodToJsonSchema(z.object({ a: z.string().nullable() }) as unknown as z.ZodTypeAny);
    const out = fromStrictInput(JSON.parse('{"a":"","__proto__":{"polluted":true}}'), s) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

const usage = { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: { web_search_requests: 0 }, service_tier: null };
function msg(stop: Anthropic.Message["stop_reason"], content: unknown[]): Anthropic.Message {
  return { id: "m", type: "message", role: "assistant", model: "x", stop_reason: stop, stop_sequence: null, content: content as Anthropic.ContentBlock[], usage: usage as Anthropic.Usage };
}
/** Answers each fill-in request with the given part inputs (chosen by the sections the request asks for). */
function partsClient(answer: (keys: string[]) => Anthropic.Message | Error) {
  const calls: Req[] = [];
  const create = async (p: Req) => {
    calls.push(structuredClone(p));
    const tool = (p.tools as Array<{ name: string; input_schema?: { properties?: object } }>).find((t) => t.name === FILL_TOOL);
    const r = tool ? answer(Object.keys(tool.input_schema?.properties ?? {})) : new Error("not a fill-in request");
    if (r instanceof Error) throw r;
    return r;
  };
  return { calls, client: { messages: { create } } };
}

const small = zodToJsonSchema(z.object({ a: z.string().nullable(), b: z.number(), c: z.object({ d: z.string() }) }) as unknown as z.ZodTypeAny);
const part = (input: unknown) => msg("tool_use", [{ type: "tool_use", id: "p", name: FILL_TOOL, input }]);

describe("fillIn", () => {
  const base = { model: "claude-haiku-5-5", system: "s", maxTokens: 1000, tools: [{ name: "submit_output" }], messages: [{ role: "user" as const, content: "p" }, { role: "assistant" as const, content: [{ type: "text" as const, text: "x" }] }], schema: small, parts: [["a", "b"], ["c"]] };

  it("asks each part with a strict, forced tool after a tool_result, and merges them (blanks back to null)", async () => {
    const s = partsClient((keys) => part(keys.includes("a") ? { a: "", b: 2, c: { d: "stray" } } : { c: { d: "y" } }));
    const seen: number[] = [];
    // The incomplete answer made two tool calls: each gets its tool_result.
    const messages = [base.messages[0]!, { role: "assistant" as const, content: [{ type: "text" as const, text: "x" }, { type: "tool_use" as const, id: "t1", name: "submit_output", input: {} }, { type: "tool_use" as const, id: "t2", name: "submit_output", input: {} }] }];
    const r = await fillIn({ ...base, messages, client: s.client, force: true, onUsage: (_u, i) => { seen.push(i); } });
    expect(r).toEqual({ ok: true, input: { a: null, b: 2, c: { d: "y" } } });
    expect(s.calls).toHaveLength(2);
    expect(seen.sort()).toEqual([0, 1]);
    const req = s.calls[0]!;
    expect(req.tool_choice).toEqual({ type: "tool", name: FILL_TOOL });
    const tool = (req.tools as Array<Record<string, unknown>>).find((t) => t.name === FILL_TOOL)!;
    expect(tool.strict).toBe(true);
    expect((req.tools as Array<{ name: string }>).map((t) => t.name)).toEqual(["submit_output", FILL_TOOL]);
    const last = req.messages.at(-1)!.content as Array<{ type: string; tool_use_id?: string }>;
    expect(last.map((x) => x.tool_use_id ?? x.type)).toEqual(["t1", "t2", "text"]);
    expect(req.cache_control).toBeUndefined();
    expect(req.messages).toHaveLength(3);
  });

  it("uses auto tool choice and no tool_result when told so", async () => {
    const s = partsClient((keys) => part(keys.includes("a") ? { a: "v", b: 1 } : { c: { d: "y" } }));
    const r = await fillIn({ ...base, client: s.client, force: false });
    expect(r.ok).toBe(true);
    expect(s.calls[0]!.tool_choice).toEqual({ type: "auto" });
    expect((s.calls[0]!.messages.at(-1)!.content as Array<{ type: string }>).map((b) => b.type)).toEqual(["text"]);
  });

  it("fails (never throws) when a part errors, makes no call, or is cut short", async () => {
    for (const bad of [new Error("400 grammar"), msg("end_turn", [{ type: "text", text: "no" }]), msg("max_tokens", [{ type: "tool_use", id: "p", name: FILL_TOOL, input: { c: {} } }])]) {
      const s = partsClient((keys) => (keys.includes("c") ? bad : part({ a: "v", b: 1 })));
      const r = await fillIn({ ...base, client: s.client, force: true });
      expect(r.ok).toBe(false);
    }
  });
});

describe("anthropic structured() fill-in before a paid retry", () => {
  const schema = z.object({ a: z.string(), b: z.object({ c: z.string() }) });
  const bad = { type: "tool_use", id: "t1", name: "submit_output", input: { a: "x" } };
  function scripted(first: Anthropic.Message[], fill: (keys: string[]) => Anthropic.Message | Error) {
    const calls: Req[] = [];
    const create = async (p: Req) => {
      calls.push(structuredClone(p));
      const tool = (p.tools as Array<{ name: string; input_schema?: { properties?: object } }>).find((t) => t.name === FILL_TOOL);
      if (tool) { const r = fill(Object.keys(tool.input_schema?.properties ?? {})); if (r instanceof Error) throw r; return r; }
      const r = first.shift();
      if (!r) throw new Error("no more responses");
      return r;
    };
    return { calls, factory: () => ({ messages: { create } }) };
  }

  it("fills an incomplete answer in parts, counts the usage, and does not retry", async () => {
    const s = scripted([msg("tool_use", [bad])], (keys) => part(keys.includes("a") ? { a: "x" } : { b: { c: "y" } }));
    let u: LlmUsage | undefined;
    const llm = createAnthropicLlm({ apiKey: "k", model: "claude-haiku-5-5", log: testLogger(), clientFactory: s.factory as never });
    expect(await llm.structured({ task: "lead_research", system: "s", prompt: "p", schema, fillIn: [["a"], ["b"]], onUsage: (x) => { u = x; } })).toEqual({ a: "x", b: { c: "y" } });
    expect(s.calls).toHaveLength(3);
    expect(u).toMatchObject({ requests: 3 });
    // The conversation is continued: the incomplete answer is in it, answered by a tool_result.
    const req = s.calls[1]!;
    expect(req.messages[1]).toMatchObject({ role: "assistant" });
    expect(req.tool_choice).toEqual({ type: "tool", name: FILL_TOOL });
  });

  it("does not force the tool on a model that refuses forced tool use", async () => {
    const s = scripted([msg("tool_use", [bad])], (keys) => part(keys.includes("a") ? { a: "x" } : { b: { c: "y" } }));
    const llm = createAnthropicLlm({ apiKey: "k", model: "claude-sonnet-5-5", log: testLogger(), clientFactory: s.factory as never });
    await llm.structured({ task: "lead_research", system: "s", prompt: "p", schema, fillIn: [["a"], ["b"]] });
    expect(s.calls[1]!.tool_choice).toEqual({ type: "auto" });
  });

  it("falls back to the normal retry when the fill-in fails, and fills in only once", async () => {
    const good = { type: "tool_use", id: "t2", name: "submit_output", input: { a: "x", b: { c: "z" } } };
    const s = scripted([msg("tool_use", [bad]), msg("tool_use", [good])], () => new Error("400 compiled grammar is too large"));
    const llm = createAnthropicLlm({ apiKey: "k", model: "claude-haiku-5-5", log: testLogger(), clientFactory: s.factory as never });
    expect(await llm.structured({ task: "lead_research", system: "s", prompt: "p", schema, fillIn: [["a"], ["b"]] })).toEqual({ a: "x", b: { c: "z" } });
    expect(s.calls.filter((c) => (c.tools as Array<{ name: string }>).some((t) => t.name === FILL_TOOL))).toHaveLength(2);
  });

  it("fills in an answer cut off by max_tokens; if that fails the cut-off is reported as before", async () => {
    const ok = scripted([msg("max_tokens", [bad])], (keys) => part(keys.includes("a") ? { a: "x" } : { b: { c: "y" } }));
    const llm = createAnthropicLlm({ apiKey: "k", model: "claude-haiku-5-5", log: testLogger(), clientFactory: ok.factory as never });
    expect(await llm.structured({ task: "lead_research", system: "s", prompt: "p", schema, fillIn: [["a"], ["b"]], failOnTruncate: true })).toEqual({ a: "x", b: { c: "y" } });
    const noCall = scripted([msg("max_tokens", [{ type: "text", text: "thinking out loud" }])], (keys) => part(keys.includes("a") ? { a: "x" } : { b: { c: "y" } }));
    const llm2 = createAnthropicLlm({ apiKey: "k", model: "claude-haiku-5-5", log: testLogger(), clientFactory: noCall.factory as never });
    expect(await llm2.structured({ task: "lead_research", system: "s", prompt: "p", schema, fillIn: [["a"], ["b"]], failOnTruncate: true })).toEqual({ a: "x", b: { c: "y" } });
    const bad2 = scripted([msg("max_tokens", [bad])], () => new Error("400"));
    const llm3 = createAnthropicLlm({ apiKey: "k", model: "claude-haiku-5-5", log: testLogger(), clientFactory: bad2.factory as never });
    await expect(llm3.structured({ task: "lead_research", system: "s", prompt: "p", schema, fillIn: [["a"], ["b"]], failOnTruncate: true })).rejects.toThrow(/max_tokens/);
  });

  it("does not fill in a valid answer, nor without the option", async () => {
    const good = { type: "tool_use", id: "t2", name: "submit_output", input: { a: "x", b: { c: "z" } } };
    for (const [first, fillIn] of [[[msg("tool_use", [good])], [["a"], ["b"]]], [[msg("tool_use", [bad]), msg("tool_use", [good])], undefined]] as const) {
      const s = scripted([...first], () => new Error("should not be called"));
      const llm = createAnthropicLlm({ apiKey: "k", model: "claude-haiku-5-5", log: testLogger(), clientFactory: s.factory as never });
      await llm.structured({ task: "lead_research", system: "s", prompt: "p", schema, ...(fillIn ? { fillIn: fillIn as unknown as string[][] } : {}) });
      expect(s.calls.every((c) => !(c.tools as Array<{ name: string }>).some((t) => t.name === FILL_TOOL))).toBe(true);
    }
  });
});

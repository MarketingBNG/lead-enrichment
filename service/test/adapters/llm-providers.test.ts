import { describe, expect, it } from "vitest";
import { z } from "zod";
import { anthropicHeaders, createAnthropicLlm } from "../../src/adapters/llm/index.js";

const log = { info: () => {}, warn: () => {}, error: () => {} };
const Schema = z.object({ name: z.string().max(5), n: z.number() });

describe("anthropic workspace header", () => {
  it("builds the header only when an id is set", () => {
    expect(anthropicHeaders("wrkspc_1")).toEqual({ "anthropic-workspace-id": "wrkspc_1" });
    expect(anthropicHeaders("  ")).toBeUndefined();
    expect(anthropicHeaders()).toBeUndefined();
  });
  it("passes it to the client factory", async () => {
    let seen: Record<string, string> | undefined;
    const llm = createAnthropicLlm({
      apiKey: "k", model: "claude-haiku-5-5", log, workspaceId: "wrkspc_1",
      clientFactory: (o) => { seen = o.defaultHeaders; return { messages: { create: async () => ({ stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "tool_use", id: "t", name: "submit_output", input: { name: "a", n: 1 } }] }) as never } }; },
    });
    expect(await llm.structured({ task: "x", system: "s", prompt: "p", schema: Schema })).toEqual({ name: "a", n: 1 });
    expect(seen).toEqual({ "anthropic-workspace-id": "wrkspc_1" });
  });
});

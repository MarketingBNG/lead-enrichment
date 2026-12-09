import { describe, it, expect } from "vitest";
import { factCheckLlm } from "../../src/research/llm-choice.js";
import { makeTestDeps } from "../helpers/deps.js";
import type { LlmPort } from "../../src/ports/index.js";

const claude = { structured: async () => ({}) as never, tag: "claude" } as unknown as LlmPort;
const gemini = { structured: async () => ({}) as never, tag: "gemini" } as unknown as LlmPort;
const shipped = () => makeTestDeps().deps.config;
const cfgWith = (provider: "claude" | "gemini") => {
  const c = structuredClone(shipped());
  c.enrichment.research.factCheck.provider = provider;
  return c;
};

describe("fact-check provider", () => {
  it("is claude by default (the shipped config)", () => {
    expect(shipped().enrichment.research.factCheck.provider).toBe("claude");
    expect(factCheckLlm({ llm: claude, gemini }, shipped())).toBe(claude);
  });
  it("uses gemini only when chosen AND a key is set; otherwise falls back to claude", () => {
    expect(factCheckLlm({ llm: claude, gemini }, cfgWith("gemini"))).toBe(gemini);
    expect(factCheckLlm({ llm: claude }, cfgWith("gemini"))).toBe(claude);
    expect(factCheckLlm({ llm: claude, gemini }, cfgWith("claude"))).toBe(claude);
  });
});

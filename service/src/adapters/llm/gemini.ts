/**
 * LlmPort on the Gemini API (generateContent, Google Search grounding).
 * Docs: https://ai.google.dev/gemini-api/docs/google-search
 *
 * structured(): the answer is asked for as ONE JSON object (shape taken from the zod schema), searched with
 * `tools: [{google_search: {}}]` when webSearch is given, then parsed and validated with zod. A bad answer is retried
 * ONCE with the errors fed back; then LlmValidationError. Gemini's thinking tokens are billed as output, so they are
 * counted in outputTokens. webSearches = the number of search queries Gemini ran (webSearchQueries).
 * The pages Gemini actually read (groundingChunks) are returned to the caller through `onSources`, so a caller can
 * keep only facts tied to a page that was really read.
 * Used for the fact check and the recent-news step (see research/fresh-news.ts); never for the main research.
 */
import type { z } from "zod";
import { TransientError, type LlmPort, type LlmUsage, type Logger } from "../../ports/index.js";
import { zodToJsonSchema } from "./zod-to-json.js";
import { LlmValidationError } from "./anthropic.js";
import { LlmTruncatedError } from "./truncated.js";

export interface GeminiLlmOptions {
  apiKey: string;
  /** Pin a version (not a "-latest" alias): an alias can change under us. */
  model: string;
  log?: Logger;
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
}

export interface GeminiSource { url: string; title: string }
export interface GeminiResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string; thought?: boolean }> };
    finishReason?: string;
    groundingMetadata?: { webSearchQueries?: string[]; groundingChunks?: Array<{ web?: { uri?: string; title?: string } }> };
  }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; cachedContentTokenCount?: number; toolUsePromptTokenCount?: number };
  modelVersion?: string;
  promptFeedback?: { blockReason?: string };
}

/** First balanced {...} in the text (the model may wrap the JSON in prose or a code fence). */
export function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  if (start < 0) throw new Error("no JSON object in the answer");
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === "\"") inStr = false; continue; }
    if (ch === "\"") inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new Error("the JSON object is cut off");
}

export function usageOf(r: GeminiResponse, model: string): LlmUsage {
  const u = r.usageMetadata ?? {};
  const cached = u.cachedContentTokenCount ?? 0;
  return {
    // Search results read into the prompt (toolUsePromptTokenCount) are billed as input.
    inputTokens: Math.max(0, (u.promptTokenCount ?? 0) - cached) + (u.toolUsePromptTokenCount ?? 0), cacheReadTokens: cached, cacheWriteTokens: 0,
    outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
    webSearches: r.candidates?.[0]?.groundingMetadata?.webSearchQueries?.length ?? 0, requests: 1, model: r.modelVersion ?? model, key: "gemini",
  };
}

const addUsage = (a: LlmUsage, b: LlmUsage): LlmUsage => ({
  ...b, inputTokens: a.inputTokens + b.inputTokens, cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens, cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  outputTokens: a.outputTokens + b.outputTokens, webSearches: a.webSearches + b.webSearches, requests: a.requests + b.requests,
});

export function sourcesOf(r: GeminiResponse): GeminiSource[] {
  const seen = new Set<string>(), out: GeminiSource[] = [];
  for (const c of r.candidates?.[0]?.groundingMetadata?.groundingChunks ?? []) {
    const url = c.web?.uri;
    if (url && !seen.has(url)) { seen.add(url); out.push({ url, title: c.web?.title ?? "" }); }
  }
  return out;
}

export function createGeminiLlm(opts: GeminiLlmOptions): LlmPort {
  const f = opts.fetch ?? fetch;
  const base = opts.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta";

  async function call(body: unknown): Promise<GeminiResponse> {
    const res = await f(`${base}/models/${opts.model}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": opts.apiKey, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 240_000),
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 300);
      // 429 / 5xx: the job queue retries later. Nothing is charged for a 429.
      if (res.status === 429 || res.status >= 500) throw new TransientError(`Gemini ${res.status}: ${text}`, undefined, res.status);
      throw new Error(`Gemini ${res.status}: ${text}`);
    }
    return (await res.json()) as GeminiResponse;
  }

  return {
    available: true,
    async structured<T>(args: Parameters<LlmPort["structured"]>[0] & { onSources?: (s: GeminiSource[]) => void }): Promise<T> {
      const shape = JSON.stringify(zodToJsonSchema(args.schema as z.ZodType));
      const ask = `${args.prompt}\n\nReply with ONE JSON object only (no prose, no code fence) that matches this JSON Schema:\n${shape}`;
      const contents: Array<{ role?: string; parts: Array<{ text: string }> }> = [{ role: "user", parts: [{ text: ask }] }];
      let usage: LlmUsage | undefined;
      // A retry continues the conversation without searching again, so the pages read are those of every attempt together.
      const sources = new Map<string, GeminiSource>();
      let lastErr = "";
      // Everything billed so far is reported once, however the call ends (the spend log must match the bill).
      const report = (): void => { if (usage) args.onUsage?.(usage); };
      for (let attempt = 0; attempt < 2; attempt++) {
        let r: GeminiResponse;
        try {
          r = await call({
            system_instruction: { parts: [{ text: args.system }] },
            contents,
            ...(args.webSearch ? { tools: [{ google_search: {} }] } : {}),
            // Thinking tokens share this budget: leave room so the JSON itself is not cut off.
            generationConfig: { maxOutputTokens: Math.max(8000, (args.maxTokens ?? 4000) * 4) },
          });
        } catch (e) { report(); throw e; }
        const u = usageOf(r, opts.model);
        usage = usage ? addUsage(usage, u) : u;
        for (const s of sourcesOf(r)) if (!sources.has(s.url)) sources.set(s.url, s);
        const cand = r.candidates?.[0];
        const text = (cand?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join("");
        let result: { value: T } | null = null;
        if (!text) {
          if (r.promptFeedback?.blockReason) { report(); throw new Error(`Gemini blocked the prompt: ${r.promptFeedback.blockReason}`); }
          lastErr = `empty answer (${cand?.finishReason ?? "no candidate"})`;
        } else {
          try {
            const obj = extractJson(text);
            const parsed = args.schema.safeParse(obj);
            if (parsed.success) result = { value: parsed.data as T };
            else {
              const fixed = args.repair?.(obj);
              if (fixed) result = { value: fixed as T };
              else lastErr = parsed.error.message.slice(0, 400);
            }
          } catch (e) {
            lastErr = (e as Error).message;
            if (cand?.finishReason === "MAX_TOKENS" && args.failOnTruncate) { report(); throw new LlmTruncatedError(`Gemini answer cut short (${lastErr})`, args.task); }
          }
        }
        if (result) { report(); args.onSources?.([...sources.values()]); return result.value; }
        contents.push({ role: "model", parts: [{ text: text || "(empty)" }] });
        contents.push({ role: "user", parts: [{ text: `That answer was not valid: ${lastErr}. Reply again with ONE valid JSON object only.` }] });
      }
      report();
      throw new LlmValidationError(`Gemini answer did not match the schema: ${lastErr}`, args.task, [lastErr]);
    },
  };
}

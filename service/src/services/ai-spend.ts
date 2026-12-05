/**
 * AI spend log: every AI call writes what it used (tokens, web searches) to stores.aiSpend, so the monthly spend figure covers
 * all of it: live research, fact checks, the weekly accuracy check, pre-call briefs, outreach drafts, call notes and batch
 * research (at half price). Best effort: logging never fails or slows the AI call it describes.
 *
 * withSpendLog wraps the app's LLM once (container.ts), so a new AI feature is counted without extra code. Batch answers do
 * not pass through the LLM port and are logged where they are read (research/batch.ts).
 */
import type { Deps } from "../deps.js";
import type { AiSpendEntry, LlmPort, LlmUsage } from "../ports/index.js";

export const AI_SPEND_RETENTION_DAYS = 400;
const DAY_MS = 86_400_000;
const lastPrune = new WeakMap<object, number>();

type SpendDeps = Pick<Deps, "stores" | "clock" | "log">;

/** Anthropic's usage block (a message or a batch answer) as counts. */
export function countsOf(u: {
  input_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null;
  output_tokens?: number | null; server_tool_use?: { web_search_requests?: number | null } | null;
} | null | undefined): Pick<AiSpendEntry, "inputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "outputTokens" | "webSearches" | "requests"> {
  return {
    inputTokens: u?.input_tokens ?? 0, cacheReadTokens: u?.cache_read_input_tokens ?? 0, cacheWriteTokens: u?.cache_creation_input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0, webSearches: u?.server_tool_use?.web_search_requests ?? 0, requests: 1,
  };
}

/** Never throws. Once a day per process, entries past the retention time are deleted. */
export async function recordAiSpend(deps: SpendDeps, e: Omit<AiSpendEntry, "at">): Promise<void> {
  const store = deps.stores.aiSpend;
  if (!store) return;
  try {
    const now = deps.clock.now();
    await store.append({ ...e, at: now.toISOString() });
    if (now.getTime() - (lastPrune.get(store) ?? 0) >= DAY_MS) {
      lastPrune.set(store, now.getTime());
      const n = await store.prune(new Date(now.getTime() - AI_SPEND_RETENTION_DAYS * DAY_MS).toISOString());
      if (n) deps.log.info({ event: "ai_spend_pruned", deleted: n }, "AI spend log: old rows deleted");
    }
  } catch (err) {
    deps.log.warn({ event: "ai_spend_log_failed", task: e.task, err: err instanceof Error ? err.message : String(err) }, "could not write the AI spend log");
  }
}

const entryOf = (task: string, u: LlmUsage): Omit<AiSpendEntry, "at"> => ({
  task, model: u.model ?? "unknown", batch: false, ...(u.key ? { key: u.key } : {}),
  inputTokens: u.inputTokens, cacheReadTokens: u.cacheReadTokens, cacheWriteTokens: u.cacheWriteTokens,
  outputTokens: u.outputTokens, webSearches: u.webSearches, requests: u.requests,
});

/** The same LLM, with every call's usage (successful or failed, the adapter reports both) written to the spend log. */
export function withSpendLog(llm: LlmPort, deps: SpendDeps): LlmPort {
  return {
    get available() { return llm.available; },
    structured: (args) => {
      // Each report is logged: with several API keys, a key that fails after being billed reports its part, and the next key
      // reports its own. The one report skipped is the adapter repeating usage because the caller's own onUsage threw.
      let repeat = false;
      return llm.structured({
        ...args,
        onUsage: (u) => {
          if (repeat) repeat = false;
          else void recordAiSpend(deps, entryOf(args.task, u));
          try { args.onUsage?.(u); } catch (e) { repeat = true; throw e; }
        },
      });
    },
  };
}

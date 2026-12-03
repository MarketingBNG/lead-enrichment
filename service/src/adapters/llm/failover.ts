/**
 * LlmPort that tries the configured keys in order and moves to the next one on a credit/quota error, retrying the same
 * call at once. Ordinary 429 rate limits and 5xx are NOT a switch (they keep their TransientError behaviour).
 * Exhausted keys are marked in the shared kv store (see keys.ts). usage.key carries the label of the key that served the call.
 */
import { isCreditError, keysForTask, type KeyState, type LlmKeyDef, type SwitchEvent } from "./keys.js";
import type { LlmPort } from "../../ports/index.js";
import { usageUsd } from "../../core/llm-cost.js";

export interface FailoverOptions {
  keys: LlmKeyDef[];
  /** One adapter per key label. */
  adapters: Record<string, LlmPort>;
  state: KeyState;
  onSwitch?: (e: SwitchEvent) => Promise<void>;
  /** Monthly spend limit per key; every call's estimated cost is added to the key that served it. */
  budget?: KeyBudgetPort;
}

/** Per-key monthly spend limit (services/ai-budget.ts). */
export interface KeyBudgetPort { blocked(label: string): Promise<boolean>; add(label: string, usd: number): Promise<void> }

export class AllKeysExhaustedError extends Error {
  constructor(task: string, detail: string) {
    super(`All LLM API keys are out of credit (${detail}); cannot run "${task}". Top up a key or wait for the monthly reset.`);
    this.name = "AllKeysExhaustedError";
  }
}

/** Every usable key has reached its monthly spend limit: an admin has to approve more. */
export class AiBudgetError extends AllKeysExhaustedError {
  constructor(task: string, detail: string) {
    super(task, detail);
    this.name = "AiBudgetError";
    this.message = `AI spend limit reached on every API key (${detail}); cannot run "${task}". Ask an admin to approve more (Request more).`;
  }
}

const alerting = new Set<string>();

/**
 * Runs fn with the first usable key; on a credit error marks that key exhausted (alerting once), and retries with the next.
 * Other errors propagate. Throws AllKeysExhaustedError when no key can serve.
 */
export async function runWithKeys<T>(o: { keys: LlmKeyDef[]; state: KeyState; onSwitch?: (e: SwitchEvent) => Promise<void>; task: string; budget?: KeyBudgetPort }, fn: (k: LlmKeyDef) => Promise<T>): Promise<T> {
  let overLimit = 0;
  for (let i = 0; i < o.keys.length; i++) {
    const k = o.keys[i]!;
    // A key at its monthly spend limit is not used (the next key is tried).
    if (o.budget && await o.budget.blocked(k.label).catch(() => false)) { overLimit++; continue; }
    const d = await o.state.decide(k.label);
    if (d === "skip") continue;
    if (d === "probe") await o.state.mark(k.label); // other instances skip it while we probe
    try {
      const out = await fn(k);
      if (d === "probe") await o.state.clear(k.label);
      return out;
    } catch (err) {
      if (!isCreditError(err)) {
        if (d === "probe") await o.state.clear(k.label); // reachable again; the error is something else
        throw err;
      }
      // Alert once per exhaustion: concurrent workers that hit the same credit error must not each alert.
      // Synchronous in-process guard plus a re-check of the shared mark (another instance may have marked it).
      if (d === "ok" && !alerting.has(k.label)) {
        alerting.add(k.label);
        try {
          if ((await o.state.decide(k.label)) === "ok") {
            await o.state.mark(k.label);
            let next: string | null = null;
            for (const n of o.keys.slice(i + 1)) if ((await o.state.decide(n.label)) !== "skip") { next = n.label; break; }
            await o.onSwitch?.({ from: k.label, to: next, reason: String((err as Error).message ?? err) }).catch(() => undefined);
          }
        } finally { alerting.delete(k.label); }
      }
    }
  }
  if (overLimit > 0) throw new AiBudgetError(o.task, o.keys.map((c) => c.label).join(", "));
  throw new AllKeysExhaustedError(o.task, o.keys.map((c) => c.label).join(", ") || "no key configured for this task");
}

export function createFailoverLlm(o: FailoverOptions): LlmPort {
  return {
    available: true,
    structured: (args) => runWithKeys({ keys: keysForTask(o.keys, args.task), state: o.state, task: args.task, ...(o.onSwitch ? { onSwitch: o.onSwitch } : {}), ...(o.budget ? { budget: o.budget } : {}) },
      (k) => o.adapters[k.label]!.structured({ ...args, ...(args.onUsage || o.budget ? { onUsage: (u) => {
        if (o.budget) void o.budget.add(k.label, usageUsd(u)).catch(() => undefined);
        args.onUsage?.({ ...u, key: k.label });
      } } : {}) })),
  };
}

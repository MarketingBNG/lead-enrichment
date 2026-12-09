/**
 * LlmPort that tries the configured keys in order and moves to the next one on a credit/quota error, retrying the same
 * call at once. Ordinary 429 rate limits and 5xx are NOT a switch (they keep their TransientError behaviour).
 * Exhausted keys are marked in the shared kv store (see keys.ts). usage.key carries the label of the key that served the call.
 */
import { isCreditError, keyStop, keysForTask, type KeyState, type LlmKeyDef, type SwitchEvent } from "./keys.js";
import type { LlmPort } from "../../ports/index.js";

export interface FailoverOptions {
  keys: LlmKeyDef[];
  /** One adapter per key label. */
  adapters: Record<string, LlmPort>;
  state: KeyState;
  onSwitch?: (e: SwitchEvent) => Promise<void>;
}

export class AllKeysExhaustedError extends Error {
  constructor(task: string, detail: string) {
    super(`All LLM API keys are out of credit or at their spending limit (${detail}); cannot run "${task}". Top up a key or raise its limit (Admin: "Try the keys now").`);
    this.name = "AllKeysExhaustedError";
  }
}

const alerting = new Set<string>();

/**
 * Runs fn with the first usable key; on a credit error marks that key exhausted (alerting once), and retries with the next.
 * Other errors propagate. Throws AllKeysExhaustedError when no key can serve.
 */
export async function runWithKeys<T>(o: { keys: LlmKeyDef[]; state: KeyState; onSwitch?: (e: SwitchEvent) => Promise<void>; task: string }, fn: (k: LlmKeyDef) => Promise<T>): Promise<T> {
  for (let i = 0; i < o.keys.length; i++) {
    const k = o.keys[i]!;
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
      const stop = keyStop(err);
      if (d === "probe") await o.state.note(k.label, stop); // still stopped: keep why up to date
      // Alert once per exhaustion: concurrent workers that hit the same credit error must not each alert.
      // Synchronous in-process guard plus a re-check of the shared mark (another instance may have marked it).
      if (d === "ok" && !alerting.has(k.label)) {
        alerting.add(k.label);
        try {
          if ((await o.state.decide(k.label)) === "ok") {
            await o.state.mark(k.label, stop);
            let next: string | null = null;
            for (const n of o.keys.slice(i + 1)) if ((await o.state.decide(n.label)) !== "skip") { next = n.label; break; }
            await o.onSwitch?.({ from: k.label, to: next, reason: String((err as Error).message ?? err), stop }).catch(() => undefined);
          }
        } finally { alerting.delete(k.label); }
      }
    }
  }
  throw new AllKeysExhaustedError(o.task, o.keys.map((c) => c.label).join(", ") || "no key configured for this task");
}

export function createFailoverLlm(o: FailoverOptions): LlmPort {
  return {
    available: true,
    structured: (args) => runWithKeys({ keys: keysForTask(o.keys, args.task), state: o.state, task: args.task, ...(o.onSwitch ? { onSwitch: o.onSwitch } : {}) },
      (k) => o.adapters[k.label]!.structured({ ...args, ...(args.onUsage ? { onUsage: (u) => args.onUsage!({ ...u, key: k.label }) } : {}) })),
  };
}

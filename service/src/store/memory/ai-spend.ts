/** In-memory AiSpendStore. Semantics match store/postgres/ai-spend.ts. */
import type { AiSpendEntry, AiSpendStore, AiSpendSum } from "../../ports/index.js";

export function createMemoryAiSpendStore(): AiSpendStore {
  const rows: AiSpendEntry[] = [];
  const refs = new Set<string>();
  return {
    async append(e) {
      if (e.ref) { if (refs.has(e.ref)) return; refs.add(e.ref); }
      rows.push({ ...e });
    },
    async summary(fromIso, toIso) {
      const from = Date.parse(fromIso), to = Date.parse(toIso);
      const out = new Map<string, AiSpendSum>();
      for (const r of rows) {
        const t = Date.parse(r.at);
        if (t < from || t >= to) continue;
        const k = [r.task, r.model, r.batch].join("|");
        const s = out.get(k) ?? { task: r.task, model: r.model, batch: r.batch, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, webSearches: 0, requests: 0 };
        s.inputTokens += r.inputTokens; s.cacheReadTokens += r.cacheReadTokens; s.cacheWriteTokens += r.cacheWriteTokens;
        s.outputTokens += r.outputTokens; s.webSearches += r.webSearches; s.requests += r.requests;
        out.set(k, s);
      }
      return [...out.values()];
    },
    async firstAt() {
      let min: number | null = null;
      for (const r of rows) { const t = Date.parse(r.at); if (min === null || t < min) min = t; }
      return min === null ? null : new Date(min).toISOString();
    },
    async prune(beforeIso) {
      const before = Date.parse(beforeIso);
      const keep = rows.filter((r) => Date.parse(r.at) >= before);
      const n = rows.length - keep.length;
      rows.splice(0, rows.length, ...keep);
      return n;
    },
  };
}

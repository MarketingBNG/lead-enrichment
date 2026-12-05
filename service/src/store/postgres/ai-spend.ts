/** Postgres AiSpendStore (table ai_spend). Semantics match store/memory/ai-spend.ts. */
import type { AiSpendStore } from "../../ports/index.js";
import { raw, type Db, type Row } from "./pool.js";

export function createPgAiSpendStore(db: Db): AiSpendStore {
  const { rows, exec } = raw(db);
  return {
    async append(e) {
      await exec(
        `INSERT INTO ai_spend (at, task, model_id, batch, api_key, ref, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, web_searches, requests)
         VALUES ($1::timestamptz, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (ref) WHERE ref IS NOT NULL DO NOTHING`,
        e.at, e.task, e.model, e.batch, e.key ?? null, e.ref ?? null,
        Math.round(e.inputTokens), Math.round(e.cacheReadTokens), Math.round(e.cacheWriteTokens), Math.round(e.outputTokens), Math.round(e.webSearches), Math.round(e.requests));
    },
    async summary(fromIso, toIso) {
      const r = await rows<Row>(
        `SELECT task, model_id, batch, sum(input_tokens)::float8 AS i, sum(cache_read_tokens)::float8 AS cr, sum(cache_write_tokens)::float8 AS cw,
                sum(output_tokens)::float8 AS o, sum(web_searches)::float8 AS ws, sum(requests)::float8 AS n
           FROM ai_spend WHERE at >= $1::timestamptz AND at < $2::timestamptz GROUP BY 1, 2, 3`, fromIso, toIso);
      return r.map((x) => ({
        task: String(x.task), model: String(x.model_id), batch: x.batch === true,
        inputTokens: Number(x.i), cacheReadTokens: Number(x.cr), cacheWriteTokens: Number(x.cw), outputTokens: Number(x.o), webSearches: Number(x.ws), requests: Number(x.n),
      }));
    },
    async firstAt() {
      const r = (await rows<Row>("SELECT min(at) AS m FROM ai_spend"))[0];
      return r?.m ? new Date(r.m as string).toISOString() : null;
    },
    async prune(beforeIso) {
      return Number(await exec("DELETE FROM ai_spend WHERE at < $1::timestamptz", beforeIso));
    },
  };
}

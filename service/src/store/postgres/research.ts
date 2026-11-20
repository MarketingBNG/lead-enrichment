/** Postgres ResearchStore (migration 006_lead_research.sql). Semantics match store/memory/research.ts. */
import type pg from "pg";
import { FEEDBACK_PARTS, type Clock, type FeedbackPart, type IdGen, type LlmUsage, type ResearchRecord, type ResearchStatus, type ResearchStore } from "../../ports/index.js";
import { ID_PREFIX, iso } from "../shared.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
const json = (v: unknown): string | null => (v === undefined ? null : JSON.stringify(v));

function toRecord(r: Row): ResearchRecord {
  const e: ResearchRecord = {
    id: r.id, zohoLeadId: r.zoho_lead_id, status: r.status, requestKey: r.request_key, reason: r.reason,
    day: r.day, requestedAt: iso(r.requested_at),
  };
  if (r.requested_by != null) e.requestedBy = r.requested_by;
  if (r.model != null) e.model = r.model;
  if (r.prompt_version != null) e.promptVersion = r.prompt_version;
  if (r.data != null) e.data = r.data;
  if (r.gate != null) e.gate = r.gate;
  if (r.usage != null) e.usage = r.usage;
  if (r.error != null) e.error = r.error;
  if (r.dispatched_at != null) e.dispatchedAt = iso(r.dispatched_at);
  if (r.completed_at != null) e.completedAt = iso(r.completed_at);
  if (r.feedback != null && Object.keys(r.feedback).length) e.feedback = r.feedback;
  return e;
}

export function createPgResearchStore(pool: pg.Pool, clock: Clock, ids: IdGen): ResearchStore {
  const q = (sql: string, params: unknown[] = []) => pool.query(sql, params);
  const now = () => clock.now().toISOString();
  return {
    async create(r) {
      const t = now();
      const ins = await q(
        `INSERT INTO lead_research (id, zoho_lead_id, status, request_key, reason, day, requested_by, gate, requested_at, completed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10) ON CONFLICT (request_key) DO NOTHING RETURNING *`,
        [ids.next(ID_PREFIX.research), r.zohoLeadId, r.status, r.requestKey, r.reason, r.day, r.requestedBy ?? null,
          json(r.gate), t, r.status === "skipped" ? t : null]);
      if (ins.rows[0]) return { record: toRecord(ins.rows[0]), created: true };
      const ex = await q("SELECT * FROM lead_research WHERE request_key=$1", [r.requestKey]);
      return { record: toRecord(ex.rows[0]), created: false };
    },
    async get(id) { const r = await q("SELECT * FROM lead_research WHERE id=$1", [id]); return r.rows[0] ? toRecord(r.rows[0]) : null; },
    async byRequestKey(key) { const r = await q("SELECT * FROM lead_research WHERE request_key=$1", [key]); return r.rows[0] ? toRecord(r.rows[0]) : null; },
    async complete(id, c) {
      const r = await q(
        `UPDATE lead_research SET status=$2, data=COALESCE($3::jsonb, data), gate=COALESCE($4::jsonb, gate),
           usage=COALESCE($5::jsonb, usage), model=COALESCE($6, model), prompt_version=COALESCE($7, prompt_version),
           error=COALESCE($8, error), completed_at=$9
         WHERE id=$1 AND status='requested' RETURNING *`,
        [id, c.status, json(c.data), json(c.gate), json(c.usage), c.model ?? null, c.promptVersion ?? null, c.error ?? null, now()]);
      return r.rows[0] ? toRecord(r.rows[0]) : null;
    },
    async setGate(id, gate) { await q("UPDATE lead_research SET gate=$2::jsonb WHERE id=$1", [id, json(gate)]); },
    async forLead(leadId, limit = 50) {
      const r = await q("SELECT * FROM lead_research WHERE zoho_lead_id=$1 ORDER BY requested_at DESC, id DESC LIMIT $2", [leadId, limit]);
      return r.rows.map(toRecord);
    },
    async forLeads(leadIds) {
      const out: Record<string, ResearchRecord[]> = {};
      if (leadIds.length === 0) return out;
      const r = await q("SELECT * FROM lead_research WHERE zoho_lead_id = ANY($1) ORDER BY requested_at DESC, id DESC", [leadIds]);
      for (const row of r.rows) { const e = toRecord(row); (out[e.zohoLeadId] ??= []).push(e); }
      return out;
    },
    async markDispatched(id) {
      const r = await q("UPDATE lead_research SET dispatched_at=$2 WHERE id=$1 AND status='requested' AND dispatched_at IS NULL", [id, now()]);
      return r.rowCount === 1;
    },
    async clearDispatched(id) { await q("UPDATE lead_research SET dispatched_at=NULL WHERE id=$1", [id]); },
    async leadIdsByGate(f) {
      const where: string[] = []; const args: unknown[] = [];
      if (f.gate === "pending") where.push("status = 'requested'");
      else if (f.gate === "todo") where.push("gate->>'outcome' = 'hold' AND gate->'review' IS NULL");
      else if (f.gate === "review") where.push("gate->>'outcome' = 'hold' AND gate->'reasons' ? 'needs_review'");
      else if (f.gate) { args.push(f.gate); where.push(`gate->>'outcome' = $${args.length}`); }
      if (f.priority) { args.push(f.priority); where.push(`gate->>'priority' = $${args.length}`); }
      const r = await q(
        `SELECT zoho_lead_id FROM (SELECT DISTINCT ON (zoho_lead_id) * FROM lead_research ORDER BY zoho_lead_id, requested_at DESC) l
          ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY (gate->>'preScore')::int DESC NULLS LAST, requested_at DESC`, args);
      return (r.rows as Row[]).map((x) => String(x.zoho_lead_id));
    },
    async stuckRequested(beforeIso) {
      const r = await q("SELECT * FROM lead_research WHERE status='requested' AND requested_at < $1 ORDER BY requested_at LIMIT 200", [beforeIso]);
      return r.rows.map(toRecord);
    },
    async countByStatus() {
      const out: Record<ResearchStatus, number> = { requested: 0, done: 0, failed: 0, skipped: 0 };
      const r = await q("SELECT status, count(*)::int AS n FROM lead_research GROUP BY status");
      for (const x of r.rows as Row[]) out[x.status as ResearchStatus] = Number(x.n);
      return out;
    },
    async setFeedback(id, part, entry) {
      const r = entry
        ? await q("UPDATE lead_research SET feedback = COALESCE(feedback, '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb) WHERE id=$1 RETURNING *", [id, part, JSON.stringify(entry)])
        : await q("UPDATE lead_research SET feedback = COALESCE(feedback, '{}'::jsonb) - $2::text WHERE id=$1 RETURNING *", [id, part]);
      return r.rows[0] ? toRecord(r.rows[0]) : null;
    },
    async sampleDone(sinceIso, limit) {
      const r = await q("SELECT * FROM lead_research WHERE status='done' AND data IS NOT NULL AND completed_at >= $1 ORDER BY random() LIMIT $2", [sinceIso, limit]);
      return r.rows.map(toRecord);
    },
    async overview(fromIso, toIso, topLimit) {
      const range = [fromIso, toIso];
      // Counts, reasons and top leads use each lead's latest research only (a re-run must not count a lead twice); usage sums every run.
      const out = { passed: 0, held: 0, failed: 0, researching: 0, reasons: {} as Record<string, number>, usage: [] as Array<LlmUsage & { model: string }>, topPassed: [] as ResearchRecord[] };
      const counts = await q(
        `SELECT CASE WHEN status='requested' THEN 'researching' WHEN gate->>'outcome'='pass' THEN 'passed'
                     WHEN gate->>'outcome'='hold' THEN 'held' WHEN status='failed' THEN 'failed' ELSE 'other' END AS k, count(*)::int AS n
           FROM (SELECT DISTINCT ON (zoho_lead_id) * FROM lead_research WHERE requested_at >= $1 AND requested_at < $2 ORDER BY zoho_lead_id, requested_at DESC) AS lead_research GROUP BY 1`, range);
      for (const x of counts.rows as Row[]) if (x.k in out && x.k !== "reasons") (out as unknown as Record<string, number>)[x.k] = Number(x.n);
      const reasons = await q(
        `SELECT r AS reason, count(*)::int AS n FROM (SELECT DISTINCT ON (zoho_lead_id) * FROM lead_research WHERE requested_at >= $1 AND requested_at < $2 ORDER BY zoho_lead_id, requested_at DESC) AS lead_research, jsonb_array_elements_text(gate->'reasons') AS r
          WHERE status <> 'requested' AND gate->>'outcome'='hold' GROUP BY r`, range);
      for (const x of reasons.rows as Row[]) out.reasons[x.reason] = Number(x.n);
      const usage = await q(
        `SELECT COALESCE(usage->>'model', model, 'unknown') AS m,
                sum((usage->>'inputTokens')::bigint)::float8 AS i, sum((usage->>'cacheReadTokens')::bigint)::float8 AS cr,
                sum((usage->>'cacheWriteTokens')::bigint)::float8 AS cw, sum((usage->>'outputTokens')::bigint)::float8 AS o,
                sum((usage->>'webSearches')::bigint)::float8 AS ws, sum((usage->>'requests')::bigint)::float8 AS rq
           FROM lead_research WHERE requested_at >= $1 AND requested_at < $2 AND usage IS NOT NULL GROUP BY 1`, range);
      out.usage = (usage.rows as Row[]).map((x) => ({ model: x.m, inputTokens: Number(x.i ?? 0), cacheReadTokens: Number(x.cr ?? 0),
        cacheWriteTokens: Number(x.cw ?? 0), outputTokens: Number(x.o ?? 0), webSearches: Number(x.ws ?? 0), requests: Number(x.rq ?? 0) }));
      const top = await q(
        `SELECT * FROM (SELECT DISTINCT ON (zoho_lead_id) * FROM lead_research WHERE requested_at >= $1 AND requested_at < $2 ORDER BY zoho_lead_id, requested_at DESC) AS lead_research WHERE status='done' AND gate->>'outcome'='pass'
          ORDER BY (gate->>'preScore')::int DESC NULLS LAST, completed_at DESC LIMIT $3`, [fromIso, toIso, topLimit]);
      out.topPassed = top.rows.map(toRecord);
      return out;
    },
    async feedbackStats() {
      const out = Object.fromEntries(FEEDBACK_PARTS.map((p) => [p, { correct: 0, wrong: 0 }])) as Record<FeedbackPart, { correct: number; wrong: number }>;
      const r = await q("SELECT k AS part, v->>'verdict' AS verdict, count(*)::int AS n FROM lead_research, jsonb_each(feedback) AS f(k, v) WHERE feedback IS NOT NULL GROUP BY 1, 2");
      for (const x of r.rows as Row[]) {
        const o = out[x.part as FeedbackPart];
        if (o && (x.verdict === "correct" || x.verdict === "wrong")) o[x.verdict as "correct" | "wrong"] = Number(x.n);
      }
      return out;
    },
  };
}

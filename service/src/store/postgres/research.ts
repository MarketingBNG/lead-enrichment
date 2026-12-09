/** Postgres ResearchStore on Prisma. Semantics match store/memory/research.ts. DISTINCT ON and jsonb queries stay in SQL. */
import { FEEDBACK_PARTS, type Clock, type FeedbackEntry, type FeedbackPart, type IdGen, type LlmUsage, type ResearchRecord, type ResearchStatus, type ResearchStore } from "../../ports/index.js";
import { ID_PREFIX, iso } from "../shared.js";
import { j, raw, type Db, type Row } from "./pool.js";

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

export function createPgResearchStore(db: Db, clock: Clock, ids: IdGen): ResearchStore {
  const { rows } = raw(db);
  // Raw query helper with the same shape the SQL below was written for ({ rows }).
  const q = async (sql: string, params: unknown[] = []) => ({ rows: await rows(sql, ...params) });
  const now = () => clock.now().toISOString();
  const order = [{ requested_at: "desc" as const }, { id: "desc" as const }];
  return {
    async create(r) {
      const t = now();
      const ins = await q(
        `INSERT INTO lead_research (id, zoho_lead_id, status, request_key, reason, day, requested_by, gate, requested_at, completed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::timestamptz,$10::timestamptz) ON CONFLICT (request_key) DO NOTHING RETURNING *`,
        [ids.next(ID_PREFIX.research), r.zohoLeadId, r.status, r.requestKey, r.reason, r.day, r.requestedBy ?? null,
          json(r.gate), t, r.status === "skipped" ? t : null]);
      if (ins.rows[0]) return { record: toRecord(ins.rows[0]), created: true };
      return { record: toRecord((await db.lead_research.findUnique({ where: { request_key: r.requestKey } }))!), created: false };
    },
    async get(id) { const r = await db.lead_research.findUnique({ where: { id } }); return r ? toRecord(r) : null; },
    async byRequestKey(key) { const r = await db.lead_research.findUnique({ where: { request_key: key } }); return r ? toRecord(r) : null; },
    async complete(id, c) {
      // Compare-and-set: only a still-requested record completes.
      const u = await db.lead_research.updateMany({
        where: { id, status: "requested" },
        data: {
          status: c.status, completed_at: new Date(now()),
          ...(c.data !== undefined ? { data: j(c.data) } : {}), ...(c.gate !== undefined ? { gate: j(c.gate) } : {}),
          ...(c.usage !== undefined ? { usage: j(c.usage) } : {}), ...(c.model != null ? { model: c.model } : {}),
          ...(c.promptVersion != null ? { prompt_version: c.promptVersion } : {}), ...(c.error != null ? { error: c.error } : {}),
        },
      });
      if (u.count !== 1) return null;
      const r = await db.lead_research.findUnique({ where: { id } });
      return r ? toRecord(r) : null;
    },
    async setGate(id, gate) { await db.lead_research.updateMany({ where: { id }, data: { gate: j(gate) } }); },
    async setData(id, data) { await db.lead_research.updateMany({ where: { id }, data: { data: j(data) } }); },
    async forLead(leadId, limit = 50) {
      return (await db.lead_research.findMany({ where: { zoho_lead_id: leadId }, orderBy: order, take: limit })).map(toRecord);
    },
    async forLeads(leadIds, opts) {
      const out: Record<string, ResearchRecord[]> = {};
      if (leadIds.length === 0) return out;
      if (opts?.slim) {
        // Counting many leads: no data / usage / feedback, ids as one jsonb list (a Prisma IN list stops at the bind-parameter limit).
        const got = await q(
          `SELECT id, zoho_lead_id, status, request_key, reason, day, requested_by, model, prompt_version, gate, error, requested_at, dispatched_at, completed_at
             FROM lead_research WHERE zoho_lead_id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb))) ORDER BY requested_at DESC, id DESC`, [JSON.stringify(leadIds)]);
        for (const row of got.rows as Row[]) { const e = toRecord(row); (out[e.zohoLeadId] ??= []).push(e); }
        return out;
      }
      for (const row of await db.lead_research.findMany({ where: { zoho_lead_id: { in: leadIds } }, orderBy: order })) {
        const e = toRecord(row); (out[e.zohoLeadId] ??= []).push(e);
      }
      return out;
    },
    async markDispatched(id) {
      // Compare-and-set: the guard that stops the LLM being paid twice.
      return (await db.lead_research.updateMany({ where: { id, status: "requested", dispatched_at: null }, data: { dispatched_at: new Date(now()) } })).count === 1;
    },
    async clearDispatched(id) { await db.lead_research.updateMany({ where: { id }, data: { dispatched_at: null } }); },
    async leadIdsByGate(f) {
      const where: string[] = []; const args: unknown[] = [];
      // State comes from the newest finished row (a running or failed re-research does not hide it); "pending" = newest row running.
      const pref = f.gate === "pending" ? "" : "(status IN ('requested','failed') OR gate IS NULL),";
      if (f.gate === "pending") where.push("status = 'requested'");
      else if (f.gate === "todo") where.push("gate->>'outcome' = 'hold' AND gate->'review' IS NULL");
      else if (f.gate === "review") where.push("gate->>'outcome' = 'hold' AND gate->'reasons' ? 'needs_review' AND gate->'review' IS NULL");
      else if (f.gate) { args.push(f.gate); where.push(`gate->>'outcome' = $${args.length}`); }
      if (f.priority) { args.push(f.priority); where.push(`gate->>'priority' = $${args.length}`); }
      const r = await q(
        `SELECT zoho_lead_id FROM (SELECT DISTINCT ON (zoho_lead_id) * FROM lead_research ORDER BY zoho_lead_id, ${pref} requested_at DESC) l
          ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY (gate->>'preScore')::int DESC NULLS LAST, requested_at DESC`, args);
      return (r.rows as Row[]).map((x) => String(x.zoho_lead_id));
    },
    async stuckRequested(beforeIso) {
      return (await db.lead_research.findMany({ where: { status: "requested", requested_at: { lt: new Date(beforeIso) } }, orderBy: { requested_at: "asc" }, take: 200 })).map(toRecord);
    },
    async failedSince(sinceIso, limit = 2000) {
      return (await db.lead_research.findMany({ where: { status: "failed", completed_at: { gte: new Date(sinceIso) } }, orderBy: { completed_at: "desc" }, take: limit })).map(toRecord);
    },
    async countByStatus() {
      const out: Record<ResearchStatus, number> = { requested: 0, done: 0, failed: 0, skipped: 0 };
      for (const x of await db.lead_research.groupBy({ by: ["status"], _count: { _all: true } })) out[x.status as ResearchStatus] = x._count._all;
      return out;
    },
    async setFeedback(id, part, entry) {
      const r = entry
        ? await q("UPDATE lead_research SET feedback = COALESCE(feedback, '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb) WHERE id=$1 RETURNING *", [id, part, JSON.stringify(entry)])
        : await q("UPDATE lead_research SET feedback = COALESCE(feedback, '{}'::jsonb) - $2::text WHERE id=$1 RETURNING *", [id, part]);
      return r.rows[0] ? toRecord(r.rows[0]) : null;
    },
    async sampleDone(sinceIso, limit) {
      const r = await q("SELECT * FROM lead_research WHERE status='done' AND data IS NOT NULL AND completed_at >= $1::timestamptz ORDER BY random() LIMIT $2", [sinceIso, limit]);
      return r.rows.map(toRecord);
    },
    async overview(fromIso, toIso, topLimit) {
      const range = [fromIso, toIso];
      // Counts, reasons and top leads use each lead's latest research only (a re-run must not count a lead twice); usage sums every run.
      const out = { passed: 0, held: 0, failed: 0, researching: 0, passedFormOnly: 0, heldFormOnly: 0, reasons: {} as Record<string, number>, usage: [] as Array<LlmUsage & { model: string }>, topPassed: [] as ResearchRecord[] };
      const counts = await q(
        `SELECT CASE WHEN status='requested' THEN 'researching' WHEN status='failed' THEN 'failed' WHEN gate->>'outcome'='pass' THEN 'passed'
                     WHEN gate->>'outcome'='hold' THEN 'held' ELSE 'other' END AS k, (status='skipped') AS sk, count(*)::int AS n
           FROM (SELECT DISTINCT ON (zoho_lead_id) * FROM lead_research WHERE requested_at >= $1::timestamptz AND requested_at < $2::timestamptz ORDER BY zoho_lead_id, requested_at DESC) AS lead_research GROUP BY 1, 2`, range);
      for (const x of counts.rows as Row[]) if (x.k in out && x.k !== "reasons") {
        const o = out as unknown as Record<string, number>; o[x.k!] = (o[x.k!] ?? 0) + Number(x.n);
        if (x.sk && x.k === "passed") out.passedFormOnly += Number(x.n);
        if (x.sk && x.k === "held") out.heldFormOnly += Number(x.n);
      }
      const reasons = await q(
        `SELECT r AS reason, count(*)::int AS n FROM (SELECT DISTINCT ON (zoho_lead_id) * FROM lead_research WHERE requested_at >= $1::timestamptz AND requested_at < $2::timestamptz ORDER BY zoho_lead_id, requested_at DESC) AS lead_research, jsonb_array_elements_text(gate->'reasons') AS r
          WHERE status <> 'requested' AND gate->>'outcome'='hold' GROUP BY r`, range);
      for (const x of reasons.rows as Row[]) out.reasons[x.reason] = Number(x.n);
      const usage = await q(
        `SELECT COALESCE(usage->>'model', model, 'unknown') AS m,
                sum((usage->>'inputTokens')::bigint)::float8 AS i, sum((usage->>'cacheReadTokens')::bigint)::float8 AS cr,
                sum((usage->>'cacheWriteTokens')::bigint)::float8 AS cw, sum((usage->>'outputTokens')::bigint)::float8 AS o,
                sum((usage->>'webSearches')::bigint)::float8 AS ws, sum((usage->>'requests')::bigint)::float8 AS rq
           FROM lead_research WHERE requested_at >= $1::timestamptz AND requested_at < $2::timestamptz AND usage IS NOT NULL GROUP BY 1`, range);
      out.usage = (usage.rows as Row[]).map((x) => ({ model: x.m, inputTokens: Number(x.i ?? 0), cacheReadTokens: Number(x.cr ?? 0),
        cacheWriteTokens: Number(x.cw ?? 0), outputTokens: Number(x.o ?? 0), webSearches: Number(x.ws ?? 0), requests: Number(x.rq ?? 0) }));
      const top = await q(
        `SELECT * FROM (SELECT DISTINCT ON (zoho_lead_id) * FROM lead_research WHERE requested_at >= $1::timestamptz AND requested_at < $2::timestamptz ORDER BY zoho_lead_id, requested_at DESC) AS lead_research WHERE status='done' AND gate->>'outcome'='pass'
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
    async wrongFeedback(sinceIso, limit) {
      const r = await q("SELECT id, zoho_lead_id, k AS part, v AS entry FROM lead_research, jsonb_each(feedback) AS f(k, v) WHERE feedback IS NOT NULL AND v->>'verdict' = 'wrong' AND v->>'at' >= $1 ORDER BY v->>'at' DESC, id, k LIMIT $2", [sinceIso, limit]);
      return (r.rows as Row[]).map((x) => ({ researchId: String(x.id), zohoLeadId: String(x.zoho_lead_id), part: x.part as FeedbackPart, entry: x.entry as FeedbackEntry }));
    },
  };
}

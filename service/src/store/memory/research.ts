/** In-memory ResearchStore. Every check-and-mutate runs without an await in between (atomic on one event loop). */
import { FEEDBACK_PARTS, type Clock, type FeedbackPart, type IdGen, type ResearchRecord, type ResearchStatus, type ResearchStore, type WrongFeedback } from "../../ports/index.js";
import { ID_PREFIX } from "../shared.js";

const clone = <T>(v: T): T => structuredClone(v);
const newestFirst = (a: ResearchRecord, b: ResearchRecord) => b.requestedAt.localeCompare(a.requestedAt) || b.id.localeCompare(a.id);

export function createMemoryResearchStore(clock: Clock, ids: IdGen): ResearchStore {
  const rows = new Map<string, ResearchRecord>();
  const byKey = new Map<string, string>();
  return {
    async create(r) {
      const existing = byKey.get(r.requestKey);
      if (existing) return { record: clone(rows.get(existing)!), created: false };
      const now = clock.now().toISOString();
      const rec: ResearchRecord = {
        id: ids.next(ID_PREFIX.research), zohoLeadId: r.zohoLeadId, status: r.status, requestKey: r.requestKey,
        reason: r.reason, day: r.day, requestedAt: now,
        ...(r.requestedBy ? { requestedBy: r.requestedBy } : {}),
        ...(r.gate ? { gate: clone(r.gate) } : {}),
        ...(r.status === "skipped" ? { completedAt: now } : {}),
      };
      rows.set(rec.id, rec);
      byKey.set(rec.requestKey, rec.id);
      return { record: clone(rec), created: true };
    },
    async get(id) { const r = rows.get(id); return r ? clone(r) : null; },
    async byRequestKey(key) { const id = byKey.get(key); return id ? clone(rows.get(id)!) : null; },
    async setGate(id, gate) { const cur = rows.get(id); if (cur) cur.gate = clone(gate); },
    async setData(id, data) { const cur = rows.get(id); if (cur) cur.data = clone(data); },
    async complete(id, c) {
      const cur = rows.get(id);
      if (!cur || cur.status !== "requested") return null;
      cur.status = c.status;
      cur.completedAt = clock.now().toISOString();
      if (c.data !== undefined) cur.data = clone(c.data);
      if (c.gate !== undefined) cur.gate = clone(c.gate);
      if (c.usage !== undefined) cur.usage = clone(c.usage);
      if (c.model !== undefined) cur.model = c.model;
      if (c.promptVersion !== undefined) cur.promptVersion = c.promptVersion;
      if (c.error !== undefined) cur.error = c.error;
      return clone(cur);
    },
    async forLead(leadId, limit = 50) {
      return [...rows.values()].filter((r) => r.zohoLeadId === leadId).sort(newestFirst).slice(0, limit).map(clone);
    },
    async forLeads(leadIds, opts) {
      const set = new Set(leadIds);
      const out: Record<string, ResearchRecord[]> = {};
      for (const r of [...rows.values()].sort(newestFirst)) {
        if (!set.has(r.zohoLeadId)) continue;
        const { data: _d, usage: _u, feedback: _f, ...rest } = r;
        (out[r.zohoLeadId] ??= []).push(clone(opts?.slim ? rest : r));
      }
      return out;
    },
    async markDispatched(id) {
      const cur = rows.get(id);
      if (!cur || cur.status !== "requested" || cur.dispatchedAt) return false;
      cur.dispatchedAt = clock.now().toISOString();
      return true;
    },
    async clearDispatched(id) { const cur = rows.get(id); if (cur) delete cur.dispatchedAt; },
    async leadIdsByGate(f) {
      const latest = new Map<string, ResearchRecord>();
      const weak = (r: ResearchRecord) => f.gate !== "pending" && (r.status === "requested" || r.status === "failed" || !r.gate);
      for (const r of rows.values()) { const p = latest.get(r.zohoLeadId); if (!p || (weak(p) && !weak(r)) || (weak(p) === weak(r) && r.requestedAt >= p.requestedAt)) latest.set(r.zohoLeadId, r); }
      return [...latest.values()].filter((r) =>
        (f.gate === "pending" ? r.status === "requested"
          : f.gate === "todo" ? r.gate?.outcome === "hold" && !r.gate.review
          : f.gate === "review" ? r.gate?.outcome === "hold" && r.gate.reasons.includes("needs_review") && !r.gate.review
          : !f.gate || r.gate?.outcome === f.gate) && (!f.priority || r.gate?.priority === f.priority))
        .sort((a, b) => (b.gate?.preScore ?? -1) - (a.gate?.preScore ?? -1) || b.requestedAt.localeCompare(a.requestedAt)).map((r) => r.zohoLeadId);
    },
    async stuckRequested(beforeIso) {
      return [...rows.values()].filter((r) => r.status === "requested" && r.requestedAt < beforeIso).map(clone);
    },
    async failedSince(sinceIso, limit = 2000) {
      return [...rows.values()].filter((r) => r.status === "failed" && !!r.completedAt && r.completedAt >= sinceIso).sort(newestFirst).slice(0, limit).map(clone);
    },
    async countByStatus() {
      const out: Record<ResearchStatus, number> = { requested: 0, done: 0, failed: 0, skipped: 0 };
      for (const r of rows.values()) out[r.status]++;
      return out;
    },
    async setFeedback(id, part, entry) {
      const cur = rows.get(id);
      if (!cur) return null;
      const fb = { ...(cur.feedback ?? {}) };
      if (entry) fb[part] = clone(entry); else delete fb[part];
      if (Object.keys(fb).length) cur.feedback = fb; else delete cur.feedback;
      return clone(cur);
    },
    async sampleDone(sinceIso, limit) {
      const done = [...rows.values()].filter((r) => r.status === "done" && r.data && (r.completedAt ?? "") >= sinceIso);
      for (let i = done.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [done[i], done[j]] = [done[j]!, done[i]!]; }
      return done.slice(0, limit).map(clone);
    },
    async overview(fromIso, toIso, topLimit) {
      const inRange = [...rows.values()].filter((r) => r.requestedAt >= fromIso && r.requestedAt < toIso);
      const out = { passed: 0, held: 0, failed: 0, researching: 0, passedFormOnly: 0, heldFormOnly: 0, reasons: {} as Record<string, number>, usage: [] as Array<import("../../ports/index.js").LlmUsage & { model: string }>, topPassed: [] as ResearchRecord[] };
      const byModel = new Map<string, import("../../ports/index.js").LlmUsage & { model: string }>();
      const latest = new Map<string, ResearchRecord>();
      for (const r of inRange) { const p = latest.get(r.zohoLeadId); if (!p || r.requestedAt >= p.requestedAt) latest.set(r.zohoLeadId, r); }
      for (const r of inRange) {
        const isLatest = latest.get(r.zohoLeadId) === r; // a re-run must not count a lead twice; usage still counts every run
        if (!isLatest) { /* counts skip older runs */ }
        else if (r.status === "requested") out.researching++;
        else if (r.status === "failed") { out.failed++; if (r.gate?.outcome === "hold") for (const x of r.gate.reasons) out.reasons[x] = (out.reasons[x] ?? 0) + 1; } // failed wins over the hold gate the handler saves with it
        else if (r.gate?.outcome === "pass") { out.passed++; if (r.status === "skipped") out.passedFormOnly++; }
        else if (r.gate?.outcome === "hold") { out.held++; if (r.status === "skipped") out.heldFormOnly++; for (const x of r.gate.reasons) out.reasons[x] = (out.reasons[x] ?? 0) + 1; }
        if (r.usage) {
          const m = r.usage.model ?? r.model ?? "unknown";
          const u = byModel.get(m) ?? { model: m, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, webSearches: 0, requests: 0 };
          u.inputTokens += r.usage.inputTokens; u.cacheReadTokens += r.usage.cacheReadTokens; u.cacheWriteTokens += r.usage.cacheWriteTokens;
          u.outputTokens += r.usage.outputTokens; u.webSearches += r.usage.webSearches; u.requests += r.usage.requests;
          byModel.set(m, u);
        }
      }
      out.usage = [...byModel.values()];
      out.topPassed = [...latest.values()].filter((r) => r.status === "done" && r.gate?.outcome === "pass")
        .sort((a, b) => (b.gate?.preScore ?? -1) - (a.gate?.preScore ?? -1) || (b.completedAt ?? "").localeCompare(a.completedAt ?? ""))
        .slice(0, topLimit).map(clone);
      return out;
    },
    async feedbackStats() {
      const out = Object.fromEntries(FEEDBACK_PARTS.map((p) => [p, { correct: 0, wrong: 0 }])) as Record<FeedbackPart, { correct: number; wrong: number }>;
      for (const r of rows.values()) for (const [p, e] of Object.entries(r.feedback ?? {})) if (e && out[p as FeedbackPart]) out[p as FeedbackPart][e.verdict]++;
      return out;
    },
    async wrongFeedback(sinceIso, limit) {
      const out: WrongFeedback[] = [];
      for (const r of rows.values()) for (const [p, e] of Object.entries(r.feedback ?? {}))
        if (e?.verdict === "wrong" && e.at >= sinceIso) out.push({ researchId: r.id, zohoLeadId: r.zohoLeadId, part: p as FeedbackPart, entry: clone(e) });
      return out.sort((a, b) => b.entry.at.localeCompare(a.entry.at)).slice(0, limit);
    },
  };
}

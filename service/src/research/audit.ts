/**
 * Weekly accuracy audit: fact-checks a random sample of last week's completed research (passed and held) and keeps an
 * accuracy score = confirmed / (confirmed + contradicted). Read-only: stored research is not changed.
 * The job runs daily and acts at most once per 7 days; results live in kv (latest + last 12 weeks).
 */
import type { Deps } from "../deps.js";
import { triage } from "../core/gate.js";
import { factCheck, type ClaimKind } from "./factcheck.js";
import { factCheckLlm } from "./llm-choice.js";
import { researchPaused } from "./pause.js";

const LAST = "research:audit:latest";
const HISTORY = "research:audit:history";
const WEEK_MS = 7 * 24 * 60 * 60_000;

export interface AuditReport {
  at: string;
  sampled: number;
  claims: number;
  confirmed: number;
  contradicted: number;
  unverified: number;
  /** confirmed / (confirmed + contradicted), 0-100; null when nothing could be judged. */
  pct: number | null;
  byKind: Partial<Record<ClaimKind, { confirmed: number; contradicted: number; unverified: number }>>;
  wrong: Array<{ zohoLeadId: string; claim: string; note: string }>;
  errors: number;
}

const read = async <T>(deps: Deps, k: string): Promise<T | null> => {
  const raw = await deps.stores.kv.get(k);
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
};

export const latestAudit = (deps: Deps) => read<AuditReport>(deps, LAST);
export const auditHistory = async (deps: Deps) => (await read<AuditReport[]>(deps, HISTORY)) ?? [];

export async function researchAudit(deps: Deps, opts: { force?: boolean } = {}): Promise<{ ran: boolean; report?: AuditReport }> {
  const f = deps.config.enrichment.research.factCheck;
  if (f.weeklyAuditSample === 0 || deps.llm.available === false) return { ran: false };
  // Paused by a manager: the audit is paid AI too. It runs at the next daily check after research is resumed.
  if (await researchPaused(deps)) return { ran: false };
  const now = deps.clock.now();
  const last = await latestAudit(deps);
  if (!opts.force && last && now.getTime() - Date.parse(last.at) < WEEK_MS) return { ran: false };

  const sample = await deps.stores.research.sampleDone(new Date(now.getTime() - WEEK_MS).toISOString(), f.weeklyAuditSample);
  const report: AuditReport = { at: now.toISOString(), sampled: 0, claims: 0, confirmed: 0, contradicted: 0, unverified: 0, pct: null, byKind: {}, wrong: [], errors: 0 };
  for (const rec of sample) {
    const lead = await deps.crm.getLead(rec.zohoLeadId).catch(() => null);
    if (!lead || !rec.data) continue;
    const domain = triage(lead, deps.config).companyDomain;
    try {
      const { result } = await factCheck(factCheckLlm(deps, deps.config), deps.config, rec.data, {
        company: lead.company ?? "", ...(domain ? { domain } : {}), pocName: [lead.firstName, lead.lastName].filter(Boolean).join(" "),
      }, now);
      report.sampled++;
      for (const c of result.claims) {
        report.claims++;
        report[c.verdict]++;
        const k = (report.byKind[c.kind] ??= { confirmed: 0, contradicted: 0, unverified: 0 });
        k[c.verdict]++;
        if (c.verdict === "contradicted" && report.wrong.length < 20) report.wrong.push({ zohoLeadId: rec.zohoLeadId, claim: c.text.slice(0, 160), note: c.note });
      }
    } catch (err) {
      report.errors++;
      deps.log.warn({ researchId: rec.id, err: String(err) }, "research audit: fact check failed for one lead");
    }
  }
  const judged = report.confirmed + report.contradicted;
  report.pct = judged ? Math.round((100 * report.confirmed) / judged) : null;
  await deps.stores.kv.set(LAST, JSON.stringify(report));
  await deps.stores.kv.set(HISTORY, JSON.stringify([report, ...(await auditHistory(deps))].slice(0, 12)));
  deps.log.info({ sampled: report.sampled, pct: report.pct, contradicted: report.contradicted }, "research audit done");
  return { ran: true, report };
}

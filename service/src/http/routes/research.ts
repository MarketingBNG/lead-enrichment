/**
 * Research maintenance for managers and ops. (Research on one lead is in leads.ts: POST /leads/:id/research.)
 *
 *   POST /research/recheck   Free. Applies the current rules to held leads again; no AI call (factCheck: true fact-checks leads before release
 *                            and re-runs checks that failed on an older fact-check prompt: paid AI). ids: only these leads.
 *   GET  /research/revenue-rule-preview  Free. How tiers would change if only a stated revenue figure counted (R03); saves nothing.
 *   POST /research/gate-preview  Free: what gate switches would change, on every researched lead (background; GET reads it).
 *   POST /research/rerun     Paid AI. Researches a set of leads again: { set, limit?, dryRun?, batch?, ids? }.
 *   POST /research/import    Facts found outside the app: { kind: "research" | "prompts" | "free_facts" | "clay_facts", ... }.
 *   GET  /research/batch     The batch that is running, if any.
 *   POST /research/batch     Collect the running batch's results now (the hourly job does this too).
 *   GET  /research/pause     Is paid research paused, by whom and why.
 *   POST /research/pause     Pause or resume paid research: { paused, reason? }. No deploy needed.
 *   GET  /research/feedback/wrong?days=30  Research parts people marked wrong (thumbs down), with their notes, newest first.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { saveFreeFacts } from "../../services/free-facts.js";
import { evaluateLead } from "../../research/orchestrator.js";
import { outdatedPassed, outdatedRoleUnknown } from "../../research/gaps.js";
import { regateHeld } from "../../research/regate.js";
import { previewRevenueRule } from "../../research/revenue-preview.js";
import { readGatePreview, startGatePreview, type GateOverrides } from "../../research/gate-preview.js";
import { researchPromptFor } from "../../research/handler.js";
import { importResearch } from "../../research/import.js";
import { batchStatus, collectBatch, offServiceIds, submitHeldBatch } from "../../research/batch.js";
import { getResearchPause, researchPaused, setResearchPause } from "../../research/pause.js";
import { RESEARCH_PROMPT_VERSION } from "../../adapters/llm/prompts.js";
import { ResearchLlmOutput } from "../../schemas/research.js";
import { zodToJsonSchema } from "../../adapters/llm/zod-to-json.js";
import { isSalesperson, user } from "./access.js";
import { HttpError } from "../types.js";
import type { RouteCtx } from "../types.js";
import { EnrichmentConfig } from "../../config/schema.js";

const DAY_MS = 86_400_000;
type RerunSet = "held" | "passed" | "role_unknown";
type EvaluateOpts = NonNullable<Parameters<typeof evaluateLead>[2]>;

interface FreeFactItem { zohoLeadId?: string; title?: string; org?: string; titleSource?: string; seniorPeople?: number; clay?: { name?: string; size?: string | null; country?: string | null; industry?: string | null; linkedin?: string | null } }
interface ClayFactItem { zohoLeadId?: string; name?: string; size?: string | null; employees?: number | null; country?: string | null; industry?: string | null; linkedin?: string | null;
  /** The same person found at the lead's company by Clay's people search: their current title. */
  person?: { title?: string; company?: string | null; linkedin?: string | null } }
interface ImportBody { kind?: string; zohoLeadId?: string; output?: unknown; model?: string; ids?: string[]; items?: unknown[] }

export function registerResearch(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  const managersOnly = (req: FastifyRequest) => { if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "Only managers and admins can do this." }); };
  const since = (days: number) => new Date(deps.clock.now().getTime() - days * DAY_MS).toISOString();

  /** Held leads whose latest research is a hold on an older prompt (past year); off-service leads are left out. */
  async function outdatedHeldIds(): Promise<string[]> {
    const latest = new Map<string, { at: string; hold: boolean; v: string }>();
    for (const r of await deps.stores.research.sampleDone(since(365), 20_000)) {
      const cur = latest.get(r.zohoLeadId);
      if (!cur || r.requestedAt > cur.at) latest.set(r.zohoLeadId, { at: r.requestedAt, hold: r.gate?.outcome === "hold", v: r.promptVersion ?? "" });
    }
    const off = await offServiceIds(deps, [...latest].filter(([, r]) => r.hold).map(([id]) => id));
    return [...latest].filter(([id, r]) => r.hold && r.v < RESEARCH_PROMPT_VERSION && !off.has(id)).map(([id]) => id);
  }

  /**
   * The sets that can be researched again. Each keeps the limits and spending rules it always had:
   *   held          hold on an older prompt; paid enrichment may follow a pass; not bound by the daily backfill cap
   *   passed        passed before the latest research checks; never spends Apollo/Clay credits again
   *   role_unknown  role could not be confirmed on an older prompt
   */
  const SETS: Record<RerunSet, { ids: () => Promise<string[]>; defaultLimit: number; maxLimit: number; opts: Partial<EvaluateOpts> }> = {
    held: { ids: outdatedHeldIds, defaultLimit: 500, maxLimit: 1000, opts: { noEnrich: false, dailyCapOverride: 10_000 } },
    passed: { ids: async () => outdatedPassed(await deps.stores.research.sampleDone(since(120), 5000)), defaultLimit: 100, maxLimit: 200, opts: { noEnrich: true } },
    role_unknown: { ids: async () => outdatedRoleUnknown(await deps.stores.research.sampleDone(since(365), 20_000)), defaultLimit: 20_000, maxLimit: 20_000, opts: {} },
  };

  /**
   * Pause or resume paid AI research (managers and ops). Kept in the database, so no deploy is needed; written to the activity log.
   * While paused no new paid research starts; research already sent to the AI finishes.
   */
  /** What reps marked wrong (thumbs down), newest first, so a manager reads it. Free; changes nothing. */
  api.get<{ Querystring: { days?: string } }>("/research/feedback/wrong", async (req) => {
    managersOnly(req);
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
    const since = new Date(deps.clock.now().getTime() - days * 86_400_000).toISOString();
    const rows = await deps.stores.research.wrongFeedback(since, 100);
    // Lead names, 10 lookups at a time (one by one took too long on a busy month).
    const leads = new Map<string, { company: string | null; name: string | null } | null>();
    const ids = [...new Set(rows.map((r) => r.zohoLeadId))];
    for (let i = 0; i < ids.length; i += 10) {
      await Promise.all(ids.slice(i, i + 10).map(async (id) => {
        const l = await deps.crm.getLead(id).catch(() => null);
        leads.set(id, l ? { company: l.company ?? null, name: [l.firstName, l.lastName].filter(Boolean).join(" ") || null } : null);
      }));
    }
    // Votes saved before names were stored: look the person up, never show a bare id.
    const unnamed = rows.some((r) => !r.entry.byName);
    const users = unnamed ? await deps.crm.listUsers().catch(() => []) : [];
    const userName = new Map(users.map((u) => [u.id, u.name || u.email || ""] as const));
    const byOf = (e: { by: string; byName?: string }) => e.byName || userName.get(e.by) || "A team member";
    return {
      days,
      items: rows.map((r) => ({
        leadId: r.zohoLeadId, researchId: r.researchId, part: r.part, note: r.entry.note ?? null, at: r.entry.at,
        by: byOf(r.entry), company: leads.get(r.zohoLeadId)?.company ?? null, name: leads.get(r.zohoLeadId)?.name ?? null,
      })),
    };
  });

  api.get("/research/pause", async (req) => {
    managersOnly(req);
    return getResearchPause(deps, { fresh: true });
  });
  api.post<{ Body: { paused?: unknown; reason?: unknown } | undefined }>("/research/pause", async (req) => {
    managersOnly(req);
    if (typeof req.body?.paused !== "boolean") throw new HttpError(400, "invalid", { message: "paused must be true or false" });
    const u = user(req);
    const reason = typeof req.body.reason === "string" ? req.body.reason : undefined;
    const value = await setResearchPause(deps, req.body.paused, { id: u.id, ...(u.name ? { name: u.name } : {}) }, reason);
    deps.log.warn({ event: req.body.paused ? "research_paused" : "research_resumed", by: u.id }, req.body.paused ? "AI research paused" : "AI research resumed");
    return value;
  });

  /**
   * Free preview of gate switches: POST {rules: {otherDmRelease: true, ...}} starts it in the background (every researched lead,
   * decided with today's settings and with the rules); GET returns the last result. Nothing about any lead is saved.
   */
  api.post<{ Body: { rules?: Record<string, unknown> } | undefined }>("/research/gate-preview", async (req) => {
    managersOnly(req);
    const gate = deps.config.enrichment.gate as Record<string, unknown>;
    const rules: GateOverrides = {};
    for (const [k, v] of Object.entries(req.body?.rules ?? {})) {
      if (!(k in gate) || (typeof v !== "boolean" && typeof v !== "number") || typeof gate[k] !== typeof v) {
        throw new HttpError(400, "invalid", { message: `rules.${k}: not a gate switch or number setting` });
      }
      (rules as Record<string, boolean | number>)[k] = v;
    }
    if (!Object.keys(rules).length) throw new HttpError(400, "invalid", { message: "rules: give at least one gate setting" });
    // The same limits as the config file (whole numbers, ranges).
    const check = EnrichmentConfig.safeParse({ ...deps.config.enrichment, gate: { ...deps.config.enrichment.gate, ...rules } });
    if (!check.success) throw new HttpError(400, "invalid", { message: check.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 300) });
    return startGatePreview(deps, rules);
  });
  api.get("/research/gate-preview", async (req) => {
    managersOnly(req);
    return (await readGatePreview(deps)) ?? { status: "none" };
  });

  /** Free preview (R03): how tiers would change if only a revenue figure a source states counted. Nothing is saved. */
  api.get("/research/revenue-rule-preview", async (req) => {
    managersOnly(req);
    const r = await previewRevenueRule(deps);
    return r;
  });

  /**
   * Free: apply the current rules to held leads again. noEnrich: leads that now pass are not sent to paid enrichment.
   * dryRun: change nothing; return how many held leads would pass (and which old reasons held them) under today's rules.
   */
  api.post<{ Body: { noEnrich?: boolean; dryRun?: boolean; factCheck?: boolean; ids?: string[] } | undefined }>("/research/recheck", async (req) => {
    managersOnly(req);
    const dryRun = req.body?.dryRun === true;
    const factCheck = req.body?.factCheck === true;
    // The fact check is paid AI. Skipping it quietly would release leads unchecked, so the request is refused instead.
    if (factCheck && !dryRun && await researchPaused(deps)) throw new HttpError(409, "research_paused", { message: "Research is paused. Resume it on the Overview page before running a paid fact check." });
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).slice(0, 2000) : undefined;
    const r = await regateHeld(deps, { force: true, noEnrich: req.body?.noEnrich === true, dryRun, factCheck, ...(ids?.length ? { ids } : {}) });
    return dryRun ? { dryRun: true, checked: r.checked, wouldPass: r.nowPass.length, wouldPassIds: r.nowPass.slice(0, 500), byOldReason: r.wouldPassByOldReason ?? {} }
      : { checked: r.checked, nowPass: r.nowPass.length, nowPassIds: r.nowPass.slice(0, 500),
        ...(factCheck ? { factChecked: r.factChecked ?? 0, factCheckHeld: r.factCheckHeld ?? [] } : {}) };
  });

  /**
   * Research a set of leads again (paid AI; stops when this month's research limit is reached).
   *   dryRun: true  count only, nothing is queued and nothing is spent
   *   batch: true   set "held" only: one batch at half price, results within 24 hours; ids picks the leads
   *   ids           without batch: only these leads of the set
   */
  api.post<{ Body: { set?: string; limit?: number; dryRun?: boolean; batch?: boolean; ids?: string[] } | undefined }>("/research/rerun", async (req) => {
    managersOnly(req);
    const b = req.body ?? {};
    const name = String(b.set ?? "") as RerunSet;
    const set = Object.hasOwn(SETS, name) ? SETS[name] : undefined;
    if (!set) throw new HttpError(400, "invalid", { message: "set must be held, passed or role_unknown" });
    if (b.batch === true) {
      if (name !== "held") throw new HttpError(400, "invalid", { message: "batch is only available for the held set" });
      return { set: name, ...(await submitHeldBatch(deps, Number(b.limit ?? 1000), (b.ids ?? []).map(String))) };
    }
    const limit = Math.min(Math.max(Math.floor(Number(b.limit)) || set.defaultLimit, 1), set.maxLimit);
    // ids: only these leads (each must still be in the set), e.g. the leads one rule fix is about.
    const wanted = new Set((b.ids ?? []).map(String));
    const all = (await set.ids()).filter((id) => !wanted.size || wanted.has(id));
    const ids = all.slice(0, limit);
    const out: { set: string; eligible: number; willRun: number; limit: number; queued: number; skipped: number; capped: boolean; paused?: boolean } = { set: name, eligible: all.length, willRun: ids.length, limit, queued: 0, skipped: 0, capped: false };
    if (b.dryRun === true) return out;
    for (const id of ids) {
      const r = await evaluateLead(deps, id, { reason: "backfill", requestedBy: user(req).id, force: true, ...set.opts });
      if (r.status === "research_capped") { out.capped = true; if (r.paused) out.paused = true; break; }
      if (r.status === "queued") out.queued++; else out.skipped++;
    }
    deps.log.info(out, "re-research queued");
    return out;
  });

  /**
   * Facts found outside the app. No AI call and no credits; Zoho is not written.
   *   research     one lead's research answer, stored through the normal checks and gate: { zohoLeadId, output, model? }
   *   prompts      the exact prompt and answer schema the app would use: { ids } (reads Zoho and the lead's site)
   *   free_facts   free Apollo/Clay search facts for leads not researched yet: { items }
   *   clay_facts   Clay's company record, stored on the lead's latest research for the gate: { items }
   */
  api.post<{ Body: ImportBody | undefined }>("/research/import", async (req) => {
    managersOnly(req);
    const b = req.body ?? {};
    const kind = String(b.kind ?? "research");
    const now = deps.clock.now().toISOString();
    const str = (v: unknown, max = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

    if (kind === "research") {
      const zohoLeadId = String(b.zohoLeadId ?? "");
      if (!zohoLeadId || b.output === undefined) throw new HttpError(400, "invalid", { message: "zohoLeadId and output are required" });
      return importResearch(deps, zohoLeadId, b.output, String(b.model ?? "subscription"), user(req).id);
    }
    if (kind === "prompts") {
      const leads = await Promise.all((b.ids ?? []).map(String).slice(0, 100).map(async (id) => {
        const lead = await deps.crm.getLead(id).catch(() => null);
        if (!lead) return { id, missing: true };
        const { p } = await researchPromptFor(deps, lead);
        return { id, system: p.system, prompt: p.prompt };
      }));
      return { schema: zodToJsonSchema(ResearchLlmOutput), leads };
    }
    if (kind === "free_facts") {
      const items = ((b.items ?? []) as FreeFactItem[]).slice(0, 10_000).flatMap((it) => {
        const id = str(it?.zohoLeadId, 40); if (!id) return [];
        const title = str(it.title), org = str(it.org), cn = str(it.clay?.name);
        if (!title && !org && !cn) return [];
        return [{ id, ...(title ? { title } : {}), ...(org ? { org } : {}), ...(title && it.titleSource === "clay" ? { titleSource: "clay" as const } : {}), ...(typeof it.seniorPeople === "number" && it.seniorPeople > 0 ? { seniorPeople: Math.min(it.seniorPeople, 999) } : {}),
          ...(cn ? { clay: { name: cn, size: str(it.clay?.size, 40) ?? null, country: str(it.clay?.country, 80) ?? null, industry: str(it.clay?.industry, 120) ?? null, linkedin: str(it.clay?.linkedin, 300) ?? null } } : {}) }];
      });
      return { stored: await saveFreeFacts(deps, items, now) };
    }
    if (kind === "clay_facts") {
      let stored = 0, noResearch = 0;
      for (const it of ((b.items ?? []) as ClayFactItem[]).slice(0, 1000)) {
        const title = str(it?.person?.title, 120), personCompany = str(it?.person?.company);
        const id = str(it?.zohoLeadId, 40), name = str(it?.name) ?? (title ? personCompany : undefined);
        if (!id || !name) continue;
        const rec = (await deps.stores.research.forLead(id, 5)).find((r) => r.status === "done" && r.data);
        if (!rec?.data) { noResearch++; continue; }
        await deps.stores.research.setData(rec.id, { ...rec.data, clayCompany: { name, size: str(it.size, 40) ?? null, employees: typeof it.employees === "number" ? it.employees : null,
          country: str(it.country, 80) ?? null, industry: str(it.industry, 120) ?? null, linkedin: str(it.linkedin, 300) ?? null, at: now },
          ...(title ? { clayPoc: { title, company: personCompany ?? name, linkedinUrl: str(it.person?.linkedin, 300) ?? null, at: now } } : {}) });
        stored++;
      }
      return { stored, noResearch };
    }
    throw new HttpError(400, "invalid", { message: "kind must be research, prompts, free_facts or clay_facts" });
  });

  api.get("/research/batch", async (req) => {
    managersOnly(req);
    const s = await batchStatus(deps);
    return s ? { batchId: s.batchId, model: s.model, leads: s.ids.length, submittedAt: s.submittedAt } : null;
  });
  api.post("/research/batch", async (req) => {
    managersOnly(req);
    return collectBatch(deps);
  });
}

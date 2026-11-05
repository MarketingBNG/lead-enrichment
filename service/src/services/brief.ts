/**
 * §8 pre-call brief builder. CRM facts are gathered deterministically; the LLM only adds the
 * hypothesis, opener, questions and watch-outs. If the LLM fails, the playbook questions are used
 * (provenance "playbook"). Results are cached in kv for one hour per record.
 */
import type { Deps } from "../deps.js";
import { PreCallBrief, BriefLlmOutput } from "../schemas/brief.js";
import type { Lead, Opportunity, RecordRef } from "../schemas/canonical.js";
import { buildBriefPrompt } from "../adapters/llm/prompts.js";
import { getEnrichedProfile, profileValues } from "../enrichment/profile.js";

export type BriefDeps = Pick<Deps, "crm" | "llm" | "stores" | "clock" | "config" | "log">;

export const BRIEF_CACHE_TTL_MS = 60 * 60 * 1000;
export const briefCacheKey = (ref: RecordRef): string => `brief:${ref.type}:${ref.id}`;

function playbookQuestions(deps: BriefDeps, stageKey: string): string[] {
  const bank = deps.config.playbook.questionBank;
  const qs = bank[stageKey] ?? bank.default ?? [];
  const out = qs.slice(0, 6);
  const filler = ["What prompted you to take this call?", "How do you handle this today?", "Who else is involved in the decision?"];
  for (const f of filler) if (out.length < 3) out.push(f);
  return out;
}

export async function buildPreCallBrief(deps: BriefDeps, ref: RecordRef, opts: { refresh?: boolean } = {}): Promise<PreCallBrief> {
  const now = deps.clock.now();
  const key = briefCacheKey(ref);
  if (!opts.refresh) {
    const cached = await deps.stores.kv.get(key);
    if (cached) {
      try {
        const c = JSON.parse(cached) as { at: number; brief: unknown };
        const parsed = PreCallBrief.safeParse(c.brief);
        if (parsed.success && now.getTime() - c.at < BRIEF_CACHE_TTL_MS) return parsed.data;
      } catch { /* stale or corrupt cache: rebuild */ }
    }
  }

  let lead: Lead | null = null;
  let opp: Opportunity | null = null;
  if (ref.type === "lead") lead = await deps.crm.getLead(ref.id);
  else if (ref.type === "opportunity") opp = await deps.crm.getOpportunity(ref.id);
  else throw new Error(`buildPreCallBrief: unsupported record type ${ref.type}`);
  const rec = lead ?? opp;
  if (!rec) throw new Error(`buildPreCallBrief: ${ref.type}:${ref.id} not found`);

  const users = await deps.crm.listUsers();
  const ownerName = rec.ownerId ? users.find((u) => u.id === rec.ownerId)?.name : undefined;
  const [activities, tasks] = await Promise.all([deps.crm.recentActivities(ref, 5), deps.crm.openTasks(ref)]);
  const history = activities.slice(0, 5).map((a) => ({ at: a.timestamp, type: a.channel ? `${a.type}:${a.channel}` : a.type, ...(a.outcome ? { outcome: a.outcome } : {}) }));
  const openTasks = tasks.filter((t) => t.status === "open").sort((a, b) => a.dueAt.localeCompare(b.dueAt)).slice(0, 5)
    .map((t) => ({ subject: t.subject, dueAt: t.dueAt }));

  const stageKey = lead ? "lead" : (opp!.stage ?? "discovery");
  const goal = deps.config.playbook.stageGoals[stageKey] ?? deps.config.playbook.stageGoals.lead ?? "Agree a clear next step";
  const who = lead
    ? { name: [lead.firstName, lead.lastName].filter(Boolean).join(" "), ...(lead.title ? { role: lead.title } : {}), company: lead.company }
    : { name: opp!.name, company: opp!.name };
  const recordFacts: Record<string, unknown> = lead
    ? { company: lead.company, domain: lead.domain, industry: lead.industry, employeeCount: lead.employeeCount, country: lead.country, icpFit: lead.icpFit, priority: lead.priority, status: lead.status, source: lead.source }
    : { stage: opp!.stage ?? opp!.legacyStage, amount: opp!.amount, closeTarget: opp!.closeTarget, discovery: opp!.discovery, stageEvidence: opp!.stageEvidence };
  if (lead && deps.stores.enrichment) {
    // Enriched profile (Apollo/Clay, Sales OS store) feeds the "Why now" and hypothesis context.
    try {
      const enriched = profileValues(await getEnrichedProfile(deps, lead.id));
      if (Object.keys(enriched).length) recordFacts.enriched = enriched;
    } catch (err) { deps.log.warn({ err: String(err), ref }, "brief: enriched profile unavailable"); }
  }
  const fallbackQs = playbookQuestions(deps, stageKey);

  let llm: BriefLlmOutput | null = null;
  try {
    const p = buildBriefPrompt({ person: who, recordFacts, history, openTasks, goal, playbookQuestions: fallbackQs });
    llm = BriefLlmOutput.parse(await deps.llm.structured({ task: "brief", system: p.system, prompt: p.prompt, schema: BriefLlmOutput }));
  } catch (err) {
    deps.log.warn({ err: String(err), ref }, "brief: LLM failed, falling back to playbook questions");
  }

  const brief = PreCallBrief.parse({
    record: ref,
    who: { ...who, ...(ownerName ? { accountOwner: ownerName } : {}) },
    whyNow: llm?.whyNow ?? [],
    hypothesis: llm?.hypothesis ?? "No AI hypothesis available; build one from the record facts.",
    history,
    openTasks,
    opener: llm?.opener ?? "",
    questions: llm?.questions ?? fallbackQs,
    // TODO: prior conversation watch-outs; ConversationStore has no lookup by record yet.
    watchOuts: llm?.watchOuts ?? [],
    goal,
    generatedAt: now.toISOString(),
    provenance: { hypothesis: "generated", opener: "generated", questions: llm ? "generated" : "playbook" },
  });
  await deps.stores.kv.set(key, JSON.stringify({ at: now.getTime(), brief }));
  return brief;
}

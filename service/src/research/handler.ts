/**
 * research.requested handler. Each request calls the LLM at most once (markDispatched compare-and-set before the call):
 *   - redelivered after dispatch => failed (outcome unknown; never pay twice);
 *   - 429 before processing => marker cleared and rethrown so the dispatcher retries;
 *   - any other error => failed, gate held with "research_failed" (a human can still click "Enrich anyway").
 * On success the gate is decided in code; a pass enqueues enrichment (Apollo first). Nothing is written to Zoho.
 */
import { withInferredCompany } from "./identity.js";
import { parseLeadForm } from "../core/lead-form.js";
import type { Handler } from "../deps.js";
import { buildResearchPrompt, RESEARCH_PROMPT_VERSION } from "../adapters/llm/prompts.js";
import { tierOfPriority, decideGate, failedResearchGate, emailNameHint, isFreeMail, isUnreadableName, triage, everPassed, waiveOffService } from "../core/gate.js";
import { contactsIn, leadContactOnSite, readCompanySiteWithContacts } from "./website.js";
import { readSiteImages } from "./site-images.js";
import { enqueueEnrichment } from "../enrichment/orchestrator.js";
import { RAW_SEP } from "./orchestrator.js";
import { checkSite, normalizeSiteUrl } from "./site-check.js";
import { isRejectedBeforeProcessing } from "../enrichment/handler.js";
import type { LlmUsage } from "../ports/index.js";
import { ResearchLlmOutput, trimDetails, type ResearchData } from "../schemas/research.js";
import { applyApolloFacts } from "./contacts.js";
import { applyPdlFacts, heldOnlyForRole } from "./pdl.js";
import { applyClayFacts, clayWorthAsking } from "./clay.js";
import { applyJobCheck } from "./job-check.js";
import { applyTwoSourceRule } from "./verify.js";
import { factCheck, sumUsage } from "./factcheck.js";
import { factCheckLlm } from "./llm-choice.js";
import { maybeFreshNews } from "./fresh-news.js";
import { buildPreCallBrief } from "../services/brief.js";
import { AllKeysExhaustedError } from "../adapters/llm/failover.js";
import { isTruncated } from "../adapters/llm/truncated.js";
import { logActivity } from "../services/activity.js";
import { RESEARCH_MAX_TOKENS, SHORTER_ANSWER_NOTE, recordTruncation } from "./truncation.js";
import { repairResearchOutput } from "./repair.js";
import { RESEARCH_FILL_PARTS } from "../adapters/llm/fill-in.js";
import { researchPaused } from "./pause.js";
import { PAUSED_ERROR } from "./orchestrator.js";
import { clearCreditRetryMark } from "./credit-retry.js";
import { dropEarly, sendEarly } from "../services/crm-push.js";


/** One Activity log row for a research outcome (what the app does by itself). Not awaited; logging never changes research. */
function logResearch(deps: Parameters<Handler>[0], rec: { zohoLeadId: string }, name: string | null | undefined, action: "research.done" | "research.held" | "research.failed", label: string, details: Record<string, unknown>): void {
  void logActivity(deps, { actorType: "system", actorId: "research", actorName: "Sales OS", action, label, recordType: "lead", recordId: rec.zohoLeadId, recordName: name || null, details });
}
/** How long each step of a research run took, in ms. */
type Steps = Record<string, number>;
const stepTimer = (steps: Steps) => { let t = Date.now(); return (name: string) => { const n = Date.now(); steps[name] = n - t; t = n; }; };
const leadNameOf = (l: { firstName?: string; lastName?: string; company?: string } | null | undefined) => [l?.firstName, l?.lastName].filter(Boolean).join(" ").trim() || l?.company || null;
const shortWhy = (s: string) => s.split(RAW_SEP)[0]!.replace(/\s+/g, " ").trim().slice(0, 120);

export const handle: Handler = async (deps, event) => {
  const id = String(event.data.researchId ?? "");
  const rec = id ? await deps.stores.research.get(id) : null;
  if (!rec) { deps.log.warn({ researchId: id }, "research.requested: unknown request; ignoring"); return; }
  if (rec.status !== "requested") return;
  if (rec.dispatchedAt) {
    if (await deps.stores.research.complete(rec.id, { status: "failed", error: "redelivered after the LLM was called; outcome unknown. Research again on demand." })) {
      logResearch(deps, rec, null, "research.failed", "Research failed: redelivered after the AI was called, outcome unknown", { reason: rec.reason });
    }
    return;
  }
  const rawLead = await deps.crm.getLead(rec.zohoLeadId);
  const lead = rawLead ? await withInferredCompany(deps, rawLead) : rawLead;
  if (!lead) {
    if (await deps.stores.research.complete(rec.id, { status: "failed", error: "lead not found in Zoho" })) {
      logResearch(deps, rec, null, "research.failed", "Research failed: lead not found in Zoho", { reason: rec.reason });
      if (!rec.requestKey.startsWith("import:")) await deps.stores.enrichment.releaseCredit("research", rec.day, rec.reason);
    }
    return;
  }
  // Paused by a manager after this run was queued: no AI call. Fail it and give the credit back (as for a missing lead);
  // new and backfill leads are picked up again after resume, on-demand ones need a person to ask again.
  if (event.data.importedOutput === undefined && await researchPaused(deps)) {
    if (await deps.stores.research.complete(rec.id, { status: "failed", error: PAUSED_ERROR })) {
      logResearch(deps, rec, leadNameOf(lead), "research.failed", "Research not started: paused by a manager", { reason: rec.reason });
      if (!rec.requestKey.startsWith("import:")) await deps.stores.enrichment.releaseCredit("research", rec.day, rec.reason);
      await clearCreditRetryMark(deps, rec.zohoLeadId);
    }
    return;
  }
  if (!(await deps.stores.research.markDispatched(rec.id))) return;

  const cfg = deps.config;
  const r = cfg.enrichment.research;
  const steps: Steps = {}, took = stepTimer(steps);
  const prompt = await researchPromptFor(deps, lead);
  took("site");
  const { unreadable, p } = prompt;
  const tier0 = rec.reason === "on_demand" || everPassed(await deps.stores.research.forLead(rec.zohoLeadId, 10)) ? waiveOffService(prompt.tier0) : prompt.tier0;
  const imported = event.data.importedOutput;

  let usage: LlmUsage | undefined;
  let llmOut;
  if (imported !== undefined) {
    // Research done outside the app (same prompt, run on a Claude subscription): validate it like an LLM answer, no API call.
    const parsed = ResearchLlmOutput.safeParse(imported);
    // Right facts in the wrong shape (a batch cannot be asked again): fix the structure before giving up on a paid answer.
    const fixed = parsed.success ? null : repairResearchOutput(imported);
    if (fixed) deps.log.info({ researchId: rec.id, zohoLeadId: rec.zohoLeadId, notes: fixed.notes }, "imported research repaired (structure only)");
    if (!parsed.success && !fixed) {
      if (await deps.stores.research.complete(rec.id, { status: "failed", error: `imported research invalid: ${parsed.error.message.slice(0, 400)}` })) {
        logResearch(deps, rec, leadNameOf(lead), "research.failed", "Research failed: imported research was not valid", { reason: rec.reason, imported: true });
      }
      return;
    }
    llmOut = parsed.success ? parsed.data : fixed!.output;
  } else try {
    const ask = (extra: string) => deps.llm.structured({
      task: "lead_research", system: p.system, prompt: p.prompt + extra, schema: ResearchLlmOutput, maxTokens: RESEARCH_MAX_TOKENS, failOnTruncate: true,
      repair: (input) => repairResearchOutput(input)?.output ?? null,
      // Still incomplete: the same conversation fills it in, in strict parts (no new searches), before a paid retry.
      fillIn: RESEARCH_FILL_PARTS,
      webSearch: { maxUses: r.maxWebSearches, toolType: r.webSearchTool, blockedDomains: r.blockedDomains },
      onUsage: (u) => { usage = usage ? sumUsage(usage, u) : u; },
    });
    try { llmOut = await ask(""); } catch (first) {
      if (!isTruncated(first)) throw first;
      // The answer ran out of room: count it, then ask once more for a shorter one.
      await recordTruncation(deps);
      deps.log.warn({ researchId: rec.id }, "research answer cut short (max_tokens); retrying once with a shorter-answer instruction");
      try { llmOut = await ask(SHORTER_ANSWER_NOTE); } catch (second) {
        if (isTruncated(second)) await recordTruncation(deps);
        throw second;
      }
    }
  } catch (err) {
    if (isRejectedBeforeProcessing(err)) { await deps.stores.research.clearDispatched(rec.id); throw err; }
    // Only real title/company holds plus research_failed: no-research guesses (dm_unknown, low score) would hide the failure.
    const base = decideGate({ lead, tier0, cfg, now: deps.clock.now() });
    const gate = failedResearchGate(base, tier0.holdReasons);
    // Keep the start of the AI's raw answer on the record so a bad answer can be looked at later.
    const raw = (err as { raw?: unknown })?.raw;
    const msg = String((err as Error)?.message ?? err) + (typeof raw === "string" ? `${RAW_SEP}${raw}` : "");
    // A paid call that failed (cut short, bad answer) still cost money: keep its usage so the spend figure counts it.
    const completed = await deps.stores.research.complete(rec.id, { status: "failed", gate, error: msg.slice(0, 2500), ...(usage ? { usage, ...(usage.model ? { model: usage.model } : {}) } : {}) });
    // No paid call happened when every AI key is out of credit: give the reserved daily/monthly research credit back.
    if (completed) logResearch(deps, rec, leadNameOf(lead), "research.failed", `Research failed: ${shortWhy(String((err as Error)?.message ?? err))}`, { reason: rec.reason, held: gate.reasons });
    if (completed && err instanceof AllKeysExhaustedError && !usage) {
      await deps.stores.enrichment.releaseCredit("research", rec.day, rec.reason);
      // Never reached the AI (another worker was re-testing a key, or every key is still out): keep the lead's one automatic
      // re-run for when a key works again. Bounded: the re-run waits while no key is usable, i.e. up to once a day.
      await clearCreditRetryMark(deps, rec.zohoLeadId);
    }
    deps.log.warn({ researchId: rec.id, err: String(err) }, "lead research failed (a failed run is retried after an hour)");
    return;
  }
  took("ai");
  await finish(deps, event, rec, lead, tier0, unreadable, llmOut, usage, imported !== undefined ? String(event.data.importedModel ?? "subscription") : undefined, prompt.contactOnSite, steps);
};

/** The research prompt the app sends for a lead (also served to outside research runs so they match exactly). */
export async function researchPromptFor(deps: Parameters<Handler>[0], rawLead: NonNullable<Awaited<ReturnType<Parameters<Handler>[0]["crm"]["getLead"]>>>) {
  const lead = await withInferredCompany(deps, rawLead);
  const cfg = deps.config;
  const r = cfg.enrichment.research;
  const tier0 = triage(lead, cfg);
  const unreadable = isUnreadableName([lead.firstName, lead.lastName].filter(Boolean).join(" "));
  const { pages: siteText, contacts: siteContacts, site: siteStatus } = await readCompanySiteWithContacts(deps.webFetch, tier0.companyDomain);
  // A live site with almost no text is pictures or JavaScript, not "no business": read its images, or say it could not be read.
  const imageText = siteStatus.live && !siteStatus.readable && siteStatus.why === "images" ? await readSiteImages(deps, siteStatus.images, siteStatus.url ?? tier0.companyDomain!) : "";
  const site = imageText ? [...siteText, { url: siteStatus.url ?? `https://${tier0.companyDomain}`, title: "Text read from the images on the site", text: imageText }] : siteText;
  const websiteNote = siteStatus.live && !siteStatus.readable && !imageText
    ? `${siteStatus.url ?? tier0.companyDomain} is live, but has almost no readable text (${siteStatus.why === "images" ? "it is mostly pictures" : "it is probably built with JavaScript"}).`
    : undefined;
  const p = buildResearchPrompt({
    company: {
      ...(lead.company ? { name: lead.company } : {}),
      ...(tier0.companyDomain ? { domain: tier0.companyDomain } : {}),
      ...(lead.country ? { country: lead.country } : {}),
      ...(lead.industry ? { industry: lead.industry } : {}),
      ...(lead.employeeCount !== undefined ? { employeeCount: lead.employeeCount } : {}),
    },
    poc: {
      name: unreadable ? "(unreadable in CRM)" : [lead.firstName, lead.lastName].filter(Boolean).join(" "),
      ...(unreadable ? { nameUnreadable: true, ...(emailNameHint(lead.email) ? { emailNameHint: emailNameHint(lead.email)! } : {}) } : {}),
      ...(lead.title ? { title: lead.title } : {}),
      ...(lead.linkedinUrl ? { linkedinUrl: lead.linkedinUrl } : {}),
    },
    industryOptions: r.industryOptions,
    maxSearches: r.maxWebSearches,
    ...(site.length ? { website: site } : {}),
    ...(websiteNote ? { websiteNote } : {}),
    form: (({ services, reason, timeline }) => ({ services, ...(reason ? { reason } : {}), ...(timeline ? { timeline } : {}) }))(parseLeadForm(lead)),
    today: deps.clock.now().toISOString().slice(0, 10),
  });
  // Free: is the lead's own phone or email on their own website? (Read from the pages above; only when the site loaded.)
  // Details written in the site's images (a contact card) count like ones in its pages.
  const fromImages = imageText ? contactsIn(imageText) : { phones: [], emails: [] };
  const allContacts = { phones: [...new Set([...siteContacts.phones, ...fromImages.phones])], emails: [...new Set([...siteContacts.emails, ...fromImages.emails])] };
  const contactOnSite = site.length ? { ...leadContactOnSite(lead, allContacts), at: deps.clock.now().toISOString() } : undefined;
  return { tier0, unreadable, p, contactOnSite };
}

async function finish(
  deps: Parameters<Handler>[0], event: Parameters<Handler>[1], rec: NonNullable<Awaited<ReturnType<Parameters<Handler>[0]["stores"]["research"]["get"]>>>,
  lead: NonNullable<Awaited<ReturnType<Parameters<Handler>[0]["crm"]["getLead"]>>>, tier0: ReturnType<typeof triage>, unreadable: boolean,
  llmOut: import("../schemas/research.js").ResearchLlmData, usageIn: LlmUsage | undefined, importedModel: string | undefined,
  contactOnSite?: ResearchData["contactOnSite"], steps: Steps = {},
): Promise<void> {
  const took = stepTimer(steps);
  const cfg = deps.config;
  const r = cfg.enrichment.research;
  let usage = usageIn;
  const pocName = unreadable ? (emailNameHint(lead.email) ?? "") : [lead.firstName, lead.lastName].filter(Boolean).join(" ");
  let data: ResearchData = {
    ...(cfg.enrichment.gate.twoSourceRule ? applyTwoSourceRule(trimDetails(llmOut)) : trimDetails(llmOut)),
  };
  // A website with notes in it ("x.com (not verified; not found in search)") is not one research confirmed: drop it (the summary
  // keeps the note), so the gate does not take it as the company's site and the site check below tests the lead's own domain.
  if (data.company.website && !normalizeSiteUrl(data.company.website)) data = { ...data, company: { ...data.company, website: null } };
  if (contactOnSite) data = { ...data, contactOnSite };
  data = await applyApolloFacts(deps, lead, tier0.companyDomain, data, llmOut.contacts, pocName);
  const prior = await deps.stores.research.forLead(rec.zohoLeadId, 10);
  // Clay's company record and the person's Clay title come from searches run outside the app (POST /research/import): keep them.
  const prevClay = prior.find((x) => x.id !== rec.id && x.status === "done" && (x.data?.clayCompany || x.data?.clayPoc))?.data;
  // A lookup that found something is not repeated (clayCheckedAt kept); one that found nothing is, as new research may know more.
  if (prevClay) data = { ...data, ...(prevClay.clayCompany && !data.clayCompany ? { clayCompany: prevClay.clayCompany } : {}), ...(prevClay.clayPoc && !data.clayPoc ? { clayPoc: prevClay.clayPoc } : {}),
    ...(prevClay.clayCheckedAt && !data.clayCheckedAt ? { clayCheckedAt: prevClay.clayCheckedAt } : {}) };
  // Free website check (dead / for sale / coming soon). Runs only where a web fetcher is wired (production), not in tests.
  const site = deps.webFetch
    ? await checkSite(data.company.website ?? (tier0.companyDomain ? `https://${tier0.companyDomain}` : undefined), deps.clock.now(), deps.webFetch).catch(() => undefined)
    : undefined;
  if (site) data = { ...data, siteCheck: site };
  let gate = decideGate({ lead, tier0, research: data, cfg, now: deps.clock.now() });
  // Held: look the contact and the company up in Clay's search once (no credits; counted against the plan's quota) and decide
  // again. Before People Data Labs, which charges per match: a Clay title often settles the role first.
  if (gate.outcome === "hold" && deps.claySearch && clayWorthAsking(gate.reasons)) {
    const withClay = await applyClayFacts(deps, lead, tier0.companyDomain, data, pocName);
    if (withClay !== data) { data = withClay; gate = decideGate({ lead, tier0, research: data, cfg, now: deps.clock.now() }); }
  }
  // Held only for want of the contact's role: ask People Data Labs (free plan, capped per month); if PDL has them at another
  // employer, one short AI job check (paid, capped per day; not for imported research). Then decide again.
  if (gate.outcome === "hold" && heldOnlyForRole(gate.reasons) && deps.pdl) {
    let next = await applyPdlFacts(deps, lead, tier0.companyDomain, data, pocName);
    if (!importedModel) next = await applyJobCheck(deps, lead, tier0.companyDomain, next, pocName);
    if (next !== data) { data = next; gate = decideGate({ lead, tier0, research: data, cfg, now: deps.clock.now() }); }
  }
  took("lookups");
  // Fact check before any credit is spent: only leads that would pass.
  // Imported research: no fact check (that would be a paid API call).
  if (gate.outcome === "pass" && r.factCheck.enabled && !importedModel) {
    // A new lead's first verdict goes to the CRM now, so it is allocated without waiting; the checked one follows. (22-24 Dec 2026: the check changed
    // none of 51 passes into a hold.)
    if (rec.reason === "new") void sendEarly(deps, rec, data, gate);
    const first = gate;
    // Recent news from Gemini first (off by default): the events it adds are fact-checked just below with everything else.
    const news = await maybeFreshNews(deps, cfg, data, { company: lead.company ?? "", ...(tier0.companyDomain ? { domain: tier0.companyDomain } : {}) });
    data = news.data;
    if (news.usage && usage) usage = sumUsage(usage, news.usage);
    try {
      const fc = await factCheck(factCheckLlm(deps, cfg), cfg, data, { company: lead.company ?? "", ...(tier0.companyDomain ? { domain: tier0.companyDomain } : {}), pocName }, deps.clock.now(),
        gate.priority === "P1" ? "lead_factcheck_strong" : "lead_factcheck"); // Tier A: checked by a stronger model
      data = { ...fc.data, factCheck: fc.result };
      if (fc.result.usage && usage) usage = sumUsage(usage, fc.result.usage);
      gate = decideGate({ lead, tier0, research: data, cfg, now: deps.clock.now() });
      if (fc.result.failed) gate = { ...gate, outcome: "hold", reasons: [...new Set([...gate.reasons, "fact_check_failed"])] };
    } catch (err) {
      if (isRejectedBeforeProcessing(err)) deps.log.warn({ researchId: rec.id }, "fact check rate-limited; holding for review");
      deps.log.warn({ researchId: rec.id, err: String(err) }, "fact check failed; lead held for human check");
      gate = { ...gate, outcome: "hold", reasons: [...new Set([...gate.reasons, "needs_review"])] };
    }
    if (first.priority !== gate.priority || first.outcome !== gate.outcome) deps.log.info({ researchId: rec.id, zohoLeadId: rec.zohoLeadId, first: `${first.outcome} ${first.priority}`, checked: `${gate.outcome} ${gate.priority}` }, "the fact check changed the first verdict");
    took("factCheck");
  }
  dropEarly(rec.zohoLeadId);
  // A manager's approve/reject lives only in gate.review on the old row: carry it over so a re-research never silently loses it.
  const prevReview = prior.find((x) => x.id !== rec.id && x.status === "done" && x.gate?.review)?.gate?.review;
  let approvalHeldOver = false;
  if (prevReview && !gate.review) {
    if (prevReview.decision === "approve") {
      // An approval stands even if the fresh research is stricter (the new evidence is still stored). Same shape as the review route.
      approvalHeldOver = gate.outcome !== "pass";
      gate = { ...gate, outcome: "pass", reasons: [], tierReason: `Approved by ${prevReview.by}`, matchedSignals: [...new Set([...gate.matchedSignals, "approved_in_review"])], review: prevReview };
    } else {
      // A rejection stands: fresh research must not turn a rejected lead into Ready (it would be allocated and enriched).
      gate = { ...gate, outcome: "hold", reasons: [...new Set([...gate.reasons, ...(prevReview.heldFor ?? [])])], review: prevReview };
    }
  }
  const done = await deps.stores.research.complete(rec.id, {
    status: "done", data, gate, promptVersion: RESEARCH_PROMPT_VERSION,
    ...(usage ? { usage, ...(usage.model ? { model: usage.model } : {}) } : {}),
    ...(importedModel ? { model: importedModel } : {}),
  });
  if (!done) return;
  deps.log.info({ researchId: rec.id, zohoLeadId: rec.zohoLeadId, reason: rec.reason, steps }, "research steps (ms)");
  const tier = tierOfPriority(gate.priority ?? null);
  const why = gate.reasons.map((x) => x.replace(/^gate:/, "").replace(/_/g, " ")).join(", ");
  logResearch(deps, rec, leadNameOf(lead), gate.outcome === "pass" ? "research.done" : "research.held",
    gate.outcome === "pass" ? `Researched lead: passed${tier ? `, tier ${tier}` : ""}${approvalHeldOver ? " (earlier approval kept)" : ""}` : `Research held: ${why || "needs a look"}`,
    { verdict: gate.outcome, ...(tier ? { tier } : {}), ...(gate.preScore !== null && gate.preScore !== undefined ? { score: gate.preScore } : {}), ...(gate.reasons.length ? { reasons: gate.reasons } : {}), steps, reason: rec.reason, ...((usage?.model ?? importedModel) ? { model: usage?.model ?? importedModel } : {}) });
  // The brief uses research context. Clear the old one now; rebuild below only where no enrichment follows (enrichment clears it again when it finishes).
  await deps.stores.kv.set(`brief:lead:${rec.zohoLeadId}`, "");
  const rebuildBrief = (): void => {
    if (gate.outcome !== "pass" || importedModel) return;
    // Not awaited: a slow or failing brief call must not delay research completion; a failure only leaves the brief blank until first open.
    void buildPreCallBrief(deps, { type: "lead", id: rec.zohoLeadId }, { refresh: true })
      .catch((err) => deps.log.warn({ researchId: rec.id, err: String(err) }, "pre-call brief not rebuilt after research"));
  };
  // Save credits: a lead that gave a work email on the company's own domain (and its own phone) needs nothing Apollo sells.
  const hasWorkEmail = !!tier0.companyDomain && !!lead.email && !isFreeMail(lead.email, cfg.enrichment.gate.freeMailDomains)
    && lead.email.toLowerCase().endsWith(`@${tier0.companyDomain}`);
  // Nothing to buy: we already have the personal email (from the form) and Apollo's free search says it has no work email.
  const nothingToBuy = !!lead.email && isFreeMail(lead.email, cfg.enrichment.gate.freeMailDomains) && data.apolloPoc?.hasEmail === false;
  if (approvalHeldOver) {
    deps.log.info({ researchId: rec.id, zohoLeadId: rec.zohoLeadId }, "re-research kept the manager's approval; no automatic enrichment");
    rebuildBrief();
  } else if (gate.outcome === "pass" && event.data.force !== true && ((hasWorkEmail && cfg.enrichment.skipWhenWorkEmail) || nothingToBuy)) {
    deps.log.info({ researchId: rec.id, zohoLeadId: rec.zohoLeadId, nothingToBuy }, "research passed; enrichment skipped to save credits (data already known)");
    rebuildBrief();
  } else if (gate.outcome === "pass" && event.data.force !== true && gate.matchedSignals.includes("incorporation_track")) {
    deps.log.info({ researchId: rec.id, zohoLeadId: rec.zohoLeadId }, "research passed (incorporation track); no automatic enrichment");
    rebuildBrief();
  } else if (gate.outcome === "pass" && event.data.noEnrich !== true) {
    const res = await enqueueEnrichment(deps, rec.zohoLeadId, {
      reason: rec.reason, lead, force: event.data.force === true, includeExcluded: event.data.includeExcluded === true,
      ...(rec.requestedBy ? { requestedBy: rec.requestedBy } : {}),
    });
    deps.log.info({ researchId: rec.id, zohoLeadId: rec.zohoLeadId, enrichment: res.status }, "research passed the gate");
    if (res.status !== "queued") rebuildBrief(); // nothing will run enrichment, so nothing will clear or rebuild it later
  } else rebuildBrief();
};


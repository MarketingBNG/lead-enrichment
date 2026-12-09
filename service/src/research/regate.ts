/**
 * Re-applies the current gate rules to leads already researched and held, using the stored research
 * (no AI call, no web search). Passed leads only get their score/tier refreshed. Runs once per GATE_RULES_VERSION from the daily backfill, or on demand.
 * A lead that now passes gets its gate updated and is queued for enrichment like any pass (Apollo caps apply).
 */
import type { Deps } from "../deps.js";
import { decideGate, GATE_RULES_VERSION, triage, waiveOffService } from "../core/gate.js";
import { enqueueEnrichment } from "../enrichment/orchestrator.js";
import { evaluateLead } from "./orchestrator.js";
import { applyApolloFacts, NAME_SEARCH_VERSION, nameSearchable } from "./contacts.js";
import { applyPdlFacts, heldOnlyForRole } from "./pdl.js";
import { applyJobCheck } from "./job-check.js";
import { leadContactOnSite, readCompanySite, readCompanySiteWithContacts, siteWorthOpening } from "./website.js";
import { FACTCHECK_PROMPT_VERSION, factCheck } from "./factcheck.js";
import { factCheckLlm } from "./llm-choice.js";
import { checkSite } from "./site-check.js";
import { researchPaused } from "./pause.js";

/** First prompt version that opens the company's website before searching. */
export const SITE_PROMPT_VERSION = "2026-11-17.2";

export const regateKey = (v: string): string => `research:regate:${v}`;

export interface RegateResult {
  checked: number; nowPass: string[]; retiered: number;
  /** dryRun only: for the leads that would pass, how many were held by each old reason. */
  wouldPassByOldReason?: Record<string, number>;
  /** factCheck only: leads fact-checked before release, and the ones the check kept held (wrong facts, or the check could not run). */
  factChecked?: number; factCheckHeld?: string[];
}

/**
 * dryRun: decide every held lead again but save nothing, queue nothing and call nobody (no Apollo lookups either).
 * factCheck: a held lead that now passes and was never fact-checked gets the fact check first (paid AI, like new research);
 * it is released only if the check passes. A check that cannot run leaves the lead held for the next re-check.
 * factCheck also re-runs a check that failed on an older fact-check prompt (held or passed lead): only the new result decides.
 * ids: only these leads.
 */
export async function regateHeld(deps: Deps, opts: { force?: boolean; noEnrich?: boolean; dryRun?: boolean; factCheck?: boolean; ids?: string[];
  /** Skip the People Data Labs step (and its job check) of a run by ids: the daily Clay step re-checks by id and must not spend them. */
  noPdl?: boolean } = {}): Promise<RegateResult> {
  const key = regateKey(GATE_RULES_VERSION);
  if (!opts.force && !opts.dryRun && (await deps.stores.kv.get(key))) return { checked: 0, nowPass: [], retiered: 0 };
  const dry = !!opts.dryRun;
  const byOld: Record<string, number> = {};
  const save = async (id: string, gate: Parameters<typeof deps.stores.research.setGate>[1]) => { if (!dry) await deps.stores.research.setGate(id, gate); };
  const since = new Date(deps.clock.now().getTime() - 365 * 86_400_000).toISOString();
  const latest = new Map<string, Awaited<ReturnType<typeof deps.stores.research.sampleDone>>[number]>();
  for (const r of await deps.stores.research.sampleDone(since, 20_000)) {
    const cur = latest.get(r.zohoLeadId);
    if (!cur || r.requestedAt > cur.requestedAt) latest.set(r.zohoLeadId, r);
  }
  const out = { checked: 0, nowPass: [] as string[], retiered: 0 };
  const fcOn = !!opts.factCheck && !dry && deps.config.enrichment.research.factCheck.enabled && deps.llm.available !== false;
  let factChecked = 0;
  const factCheckHeld: string[] = [];
  const only = opts.ids?.length ? new Set(opts.ids) : null;
  for (const rec of latest.values()) {
    if (only && !only.has(rec.zohoLeadId)) continue;
    if (!rec.gate || !rec.data || rec.gate.review) continue; // a person decided: keep it
    const wasPass = rec.gate.outcome === "pass";
    // Newer research on this lead (requested/failed/skipped) wins over this record.
    const hist = await deps.stores.research.forLead(rec.zohoLeadId, 1);
    if (hist[0] && hist[0].id !== rec.id) continue;
    const lead = await deps.crm.getLead(rec.zohoLeadId).catch(() => null);
    if (!lead) continue;
    out.checked++;
    const t0 = triage(lead, deps.config);
    // Research from before the free Apollo facts existed (own title by LinkedIn, company name, decision makers at the found website): add them once.
    // Held leads with no Apollo title, researched before the name search existed (6 Dec 2026): once more, so it runs.
    const pocName = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
    const nameSearchDue = !wasPass && !rec.data.apolloPoc && !rec.data.apolloNameSearchedAt && nameSearchable(lead.company, pocName);
    // The first name search (6 Dec 2026) matched loosely ("business" / Orange Business): a title it gave is looked up again with the
    // strict match, held or passed, and the earlier title and company are not kept.
    const nameRedo = !!rec.data.apolloNameSearchedAt && (rec.data.apolloNameSearchVersion ?? 1) < NAME_SEARCH_VERSION && !!rec.data.apolloPoc;
    const passedOnLooseMatch = wasPass && nameRedo && (rec.gate.evaluatedAt ?? "") >= rec.data.apolloNameSearchedAt!;
    if ((!rec.data.apolloFactsOk || nameSearchDue || nameRedo) && !dry) {
      const input = nameRedo ? { ...rec.data, apolloPoc: undefined, apolloCompany: undefined } : rec.data;
      const fresh = await applyApolloFacts(deps, lead, t0.companyDomain, input, (rec.data.decisionMakers ?? []).filter((d) => d.source === "web") as never, pocName).catch(() => null);
      // Apollo refused (rate limit): wait a little, leave this lead for the next run instead of saving "nothing found".
      if (fresh && !fresh.apolloFactsOk) { await new Promise((r) => setTimeout(r, deps.env.NODE_ENV === "test" ? 0 : 5_000)); }
      else if (fresh) {
        // Keep what the earlier lookup had if this one came back empty (Apollo unavailable).
        if (!fresh.decisionMakers?.length && rec.data.decisionMakers?.length) fresh.decisionMakers = rec.data.decisionMakers;
        const looseTitleGone = nameRedo && fresh.apolloPoc?.apolloId !== rec.data.apolloPoc?.apolloId;
        if (!nameRedo && !fresh.apolloPoc && rec.data.apolloPoc) fresh.apolloPoc = rec.data.apolloPoc;
        if (!nameRedo && !fresh.apolloCompany && rec.data.apolloCompany) fresh.apolloCompany = rec.data.apolloCompany;
        if (!fresh.apolloPoc) delete fresh.apolloPoc;
        if (!fresh.apolloCompany) delete fresh.apolloCompany;
        rec.data = fresh;
        await deps.stores.research.setData(rec.id, fresh);
        // Released on a title the strict match does not give (a different person or none): decide it again (held if today's rules say so).
        // A title the strict match confirms leaves the earlier decision as it was.
        if (passedOnLooseMatch && looseTitleGone) {
          const again = decideGate({ lead, tier0: t0, research: rec.data, cfg: deps.config, now: deps.clock.now() });
          if (again.outcome === "hold") { await save(rec.id, again); out.retiered++; continue; }
        }
      }
    }
    // Held because the role is unknown, researched before the website match existed: is their phone/email on their own site? (free)
    if (!wasPass && rec.data.contactOnSite === undefined && rec.gate.reasons.includes("dm_unknown") && deps.webFetch && siteWorthOpening(t0.companyDomain)) {
      const { pages, contacts } = await readCompanySiteWithContacts(deps.webFetch, t0.companyDomain).catch(() => ({ pages: [], contacts: { phones: [], emails: [] } }));
      if (pages.length) {
        rec.data = { ...rec.data, contactOnSite: { ...leadContactOnSite(lead, contacts), at: deps.clock.now().toISOString() } };
        if (!dry) await deps.stores.research.setData(rec.id, rec.data);
      }
    }
    // Held because the role is unknown, asked for by id: look the contact up in People Data Labs once (free plan, capped per month),
    // and when PDL has them at another employer, the AI job check (paid, capped per day). Only for named leads (the daily PDL step
    // names a few): a re-check of every held lead would spend the month's matches on whichever came first.
    if (!wasPass && !dry && only && !opts.noPdl && deps.pdl && heldOnlyForRole(rec.gate.reasons)) {
      const pocName = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
      let fresh = await applyPdlFacts(deps, lead, t0.companyDomain, rec.data, pocName);
      // Imported research (a subscription answer) gets no paid AI call, as in research itself.
      if (!rec.requestKey.startsWith("import:")) fresh = await applyJobCheck(deps, lead, t0.companyDomain, fresh, pocName);
      if (fresh !== rec.data) { rec.data = fresh; await deps.stores.research.setData(rec.id, fresh); }
    }
    // A fact check that failed on an older prompt (any detail wrong held the lead): run it again; only the new result counts.
    let staleFcFailed = false;
    if (fcOn && rec.data.factCheck?.failed && (rec.data.factCheck.promptVersion ?? "") < FACTCHECK_PROMPT_VERSION) {
      try {
        const pocName = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
        const fc = await factCheck(factCheckLlm(deps, deps.config), deps.config, rec.data, { company: lead.company ?? "", ...(t0.companyDomain ? { domain: t0.companyDomain } : {}), pocName },
          deps.clock.now(), rec.gate.priority === "P1" ? "lead_factcheck_strong" : "lead_factcheck");
        rec.data = { ...fc.data, factCheck: fc.result };
        await deps.stores.research.setData(rec.id, rec.data);
        factChecked++;
        staleFcFailed = fc.result.failed;
        if (fc.result.failed) factCheckHeld.push(rec.zohoLeadId);
      } catch (err) {
        deps.log.warn({ researchId: rec.id, err: String(err) }, "re-check: fact check could not run again; lead left as it is");
        factCheckHeld.push(rec.zohoLeadId);
        continue;
      }
    }
    // The stored check decides whether the fact check holds this lead; the reason alone only counts for research saved without the check's result.
    const fcHeld = !!rec.data.factCheck?.failed || (!rec.data.factCheck && rec.gate.reasons.includes("fact_check_failed"));
    let gate = decideGate({ lead, tier0: wasPass ? waiveOffService(t0) : t0, research: rec.data, cfg: deps.config, now: deps.clock.now() });
    // Passed before the fact check could hold it (re-check released fact-check holds until 2 Dec 2026), and the new check disproves the company.
    if (wasPass && staleFcFailed) {
      await save(rec.id, { ...gate, outcome: "hold", reasons: [...new Set([...gate.reasons, "fact_check_failed"])] });
      out.retiered++; continue;
    }
    // Still held, but Apollo's facts removed a wrong reason (role / company not found): save the corrected reasons.
    if (!wasPass && gate.outcome === "hold" && ["apollo_title_overrides", "apollo_knows_company", "clay_knows_company"].some((x) => gate.matchedSignals.includes(x) && !rec.gate!.matchedSignals?.includes(x))) {
      await save(rec.id, gate); out.retiered++; continue;
    }
    // A passed lead that is now clearly junk (test record, fake email...) goes back to held.
    if (wasPass && gate.outcome === "hold" && gate.reasons.some((x) => ["junk_lead", "no_us_link", "company_not_found", "bank_account_only", "visa_only", "wealth_management_only", "non_profit_or_course", "no_contact", "generic_company", "domain_mismatch", "website_not_live", "company_mismatch", "local_india_only"].includes(x))) { await save(rec.id, gate); out.retiered++; continue; }
    // Still passed, held now only for a softer reason: keep it passed but apply the new tier rules.
    if (wasPass && gate.outcome !== "pass") {
      if (gate.priority !== rec.gate.priority || gate.tierReason !== rec.gate.tierReason) { await save(rec.id, { ...rec.gate, priority: gate.priority, tierReason: gate.tierReason, preScore: gate.preScore }); out.retiered++; }
      continue;
    }
    // Still held but for different reasons under today's rules: save them, so the lead shows why it is held now (not a reason since fixed).
    if (!wasPass && gate.outcome === "hold") {
      const now = [...new Set([...gate.reasons, ...(fcHeld ? ["fact_check_failed"] : [])])];
      if ([...now].sort().join() !== [...rec.gate.reasons].sort().join()) { await save(rec.id, { ...gate, reasons: now }); out.retiered++; }
      continue;
    }
    if (gate.outcome !== "pass") continue;
    // The gate rules never see the fact check: a hold it caused (company disproved, or the check errored) is not undone here.
    // A "needs a person" hold that a gate rule added (website/company name, generic name, unknown role) is re-decided like any other;
    // only the one left by a fact check that could not run stays for a person. With factCheck asked for, that one is re-decided too
    // (a bare "needs a person" can also be the low-confidence rule): a lead that now passes gets the fact check first and is released
    // only if it passes; a check that cannot run leaves it held.
    const ruleReview = rec.gate.reasons.some((x) => ["domain_mismatch", "generic_company", "dm_unknown", "company_status_unclear", "company_found_by_name", "big_company_employee", "research_inconsistent"].includes(x));
    if (!wasPass && (fcHeld || (rec.gate.reasons.includes("needs_review") && !ruleReview && !opts.factCheck))) continue;
    // Already passed: only refresh the score/tier (never re-queue or flip to hold).
    if (wasPass) {
      if (gate.preScore !== rec.gate.preScore || gate.priority !== rec.gate.priority || gate.tierReason !== rec.gate.tierReason) { await save(rec.id, gate); out.retiered++; }
      continue;
    }
    // Fact check before release, as new research gets (only research that never had one).
    if (fcOn && !rec.data.factCheck) {
      try {
        const pocName = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
        const fc = await factCheck(factCheckLlm(deps, deps.config), deps.config, rec.data, { company: lead.company ?? "", ...(t0.companyDomain ? { domain: t0.companyDomain } : {}), pocName },
          deps.clock.now(), gate.priority === "P1" ? "lead_factcheck_strong" : "lead_factcheck");
        rec.data = { ...fc.data, factCheck: fc.result };
        await deps.stores.research.setData(rec.id, rec.data);
        factChecked++;
        gate = decideGate({ lead, tier0: t0, research: rec.data, cfg: deps.config, now: deps.clock.now() });
        if (fc.result.failed) gate = { ...gate, outcome: "hold", reasons: [...new Set([...gate.reasons, "fact_check_failed"])] };
        if (gate.outcome !== "pass") { await save(rec.id, gate); out.retiered++; factCheckHeld.push(rec.zohoLeadId); continue; }
      } catch (err) {
        deps.log.warn({ researchId: rec.id, err: String(err) }, "re-check: fact check could not run; lead stays held");
        factCheckHeld.push(rec.zohoLeadId);
        continue;
      }
    }
    await save(rec.id, gate);
    out.nowPass.push(rec.zohoLeadId);
    if (dry) { for (const x of rec.gate.reasons) byOld[x] = (byOld[x] ?? 0) + 1; continue; }
    // Role still unknown: ready to call, but no paid Apollo/Clay lookup until someone clicks Enrich.
    if (gate.dm === "unknown" || gate.matchedSignals.includes("individual_track") || gate.matchedSignals.includes("incorporation_track")) { deps.log.info({ researchId: rec.id, zohoLeadId: rec.zohoLeadId }, "held lead passes (role unknown), not enriched"); continue; }
    if (opts.noEnrich) continue; // free re-check only: no paid Apollo/Clay lookup is queued
    const res = await enqueueEnrichment(deps, rec.zohoLeadId, { reason: "backfill", lead });
    deps.log.info({ researchId: rec.id, zohoLeadId: rec.zohoLeadId, enrichment: res.status }, "held lead passes under current gate rules");
  }
  // Passed from the form alone (no research row with data): refresh their tier under the current rules too.
  for (const id of only ? [] : await deps.stores.research.leadIdsByGate({ gate: "pass" })) {
    const rec = (await deps.stores.research.forLead(id, 1))[0];
    if (!rec?.gate || rec.status !== "skipped" || rec.gate.review) continue;
    const lead = await deps.crm.getLead(id).catch(() => null);
    if (!lead) continue;
    out.checked++;
    const gate = decideGate({ lead, tier0: waiveOffService(triage(lead, deps.config)), cfg: deps.config, now: deps.clock.now() });
    if (gate.outcome === "hold") { await save(rec.id, gate); out.retiered++; continue; }
    if (gate.priority !== rec.gate.priority || gate.tierReason !== rec.gate.tierReason) { await save(rec.id, gate); out.retiered++; }
  }
  if (dry) return { ...out, wouldPassByOldReason: byOld };
  await deps.stores.kv.set(key, new Date().toISOString());
  return opts.factCheck ? { ...out, factChecked, factCheckHeld } : out;
}

/**
 * Ready leads whose website was live when researched: check the site again once it is `maxAgeDays` old (free).
 * A site that is now for sale or down is saved, Apollo's free search is asked again, and the lead re-decided. Still held:
 * it is researched again (web search for the person and company, at most `maxResearch` a day) and that research decides,
 * instead of holding it on the site alone. A person's decision (review) is kept. At most `limit` sites a day.
 */
export async function recheckReadySites(deps: Deps, limit: number, maxAgeDays = 30, maxResearch = 10): Promise<{ checked: number; changed: number; heldAgain: string[]; researched: string[] }> {
  const out = { checked: 0, changed: 0, heldAgain: [] as string[], researched: [] as string[] };
  if (!deps.webFetch || limit <= 0) return out;
  const guard = `research:site-recheck:${deps.clock.now().toISOString().slice(0, 10)}`;
  if (await deps.stores.kv.get(guard)) return out;
  await deps.stores.kv.set(guard, "1");
  const now = deps.clock.now();
  const old = new Date(now.getTime() - maxAgeDays * 86_400_000).toISOString();
  const latest = new Map<string, Awaited<ReturnType<typeof deps.stores.research.sampleDone>>[number]>();
  for (const r of await deps.stores.research.sampleDone(new Date(now.getTime() - 365 * 86_400_000).toISOString(), 20_000)) {
    const cur = latest.get(r.zohoLeadId);
    if (!cur || r.requestedAt > cur.requestedAt) latest.set(r.zohoLeadId, r);
  }
  const due: Array<Awaited<ReturnType<typeof deps.stores.research.sampleDone>>[number]> = [];
  for (const rec of latest.values()) {
    if (due.length >= limit) break;
    const sc = rec.data?.siteCheck;
    if (rec.gate?.outcome !== "pass" || rec.gate.review || sc?.status !== "live" || sc.checkedAt > old) continue;
    const hist = await deps.stores.research.forLead(rec.zohoLeadId, 1);
    if (hist[0] && hist[0].id !== rec.id) continue;
    due.push(rec);
  }
  const one = async (rec: (typeof due)[number]) => {
    out.checked++;
    const fresh = await checkSite(rec.data!.siteCheck!.url, now, deps.webFetch).catch(() => undefined);
    if (!fresh || fresh.status === "unknown") return; // could not tell: try again another day
    let data = { ...rec.data!, siteCheck: fresh };
    await deps.stores.research.setData(rec.id, data);
    if (fresh.status === "live") return;
    out.changed++;
    const lead = await deps.crm.getLead(rec.zohoLeadId).catch(() => null);
    if (!lead) return;
    const t0 = triage(lead, deps.config);
    // The site is down: before deciding, ask Apollo's free search again whether it knows the company (saved with the research).
    const pocName = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
    const apollo = await applyApolloFacts(deps, lead, t0.companyDomain, data, (data.decisionMakers ?? []).filter((d) => d.source === "web") as never, pocName).catch(() => null);
    if (apollo?.apolloFactsOk) { data = { ...apollo, siteCheck: fresh }; await deps.stores.research.setData(rec.id, data); }
    const gate = decideGate({ lead, tier0: waiveOffService(t0), research: data, cfg: deps.config, now });
    if (gate.outcome !== "hold") return;
    // Nothing confirms the company without its site: research it again (web search for the person and the company; it also
    // checks the site again, so a short outage clears). That research decides; no paid Apollo/Clay lookup follows it.
    if (out.researched.length < maxResearch) {
      const res = await evaluateLead(deps, rec.zohoLeadId, { reason: "backfill", lead, force: true, noEnrich: true }).catch(() => null);
      if (res?.status === "queued") { out.researched.push(rec.zohoLeadId); return; }
    }
    // No research possible (budget used up): hold it now if the site is the reason, as before.
    if (gate.reasons.includes("website_not_live")) { await deps.stores.research.setGate(rec.id, gate); out.heldAgain.push(rec.zohoLeadId); }
  };
  for (let i = 0; i < due.length; i += 5) await Promise.all(due.slice(i, i + 5).map(one)); // 5 sites at a time
  if (out.changed) deps.log.info(out, "ready leads: website re-checked");
  return out;
}

/**
 * Held as "company not found" by research that never opened the company's site: if the site loads now,
 * research again (uses today's backfill research budget; at most `limit` per run, newest prompt versions skipped).
 */
export async function retryNotFoundWithSite(deps: Deps, limit: number): Promise<{ checked: number; queued: number }> {
  const out = { checked: 0, queued: 0 };
  if (!deps.webFetch || limit <= 0) return out;
  // The scan loads a year of research rows: run it at most once a day (the hourly backfill calls this every run).
  const guard = `research:notfound-retry:${deps.clock.now().toISOString().slice(0, 10)}`;
  if (await deps.stores.kv.get(guard)) return out;
  // Paused: do not use up today's one pass (the guard below) on leads that cannot be researched now.
  if (await researchPaused(deps)) return out;
  await deps.stores.kv.set(guard, "1");
  const since = new Date(deps.clock.now().getTime() - 365 * 86_400_000).toISOString();
  const latest = new Map<string, Awaited<ReturnType<typeof deps.stores.research.sampleDone>>[number]>();
  for (const r of await deps.stores.research.sampleDone(since, 20_000)) {
    const cur = latest.get(r.zohoLeadId);
    if (!cur || r.requestedAt > cur.requestedAt) latest.set(r.zohoLeadId, r);
  }
  for (const rec of latest.values()) {
    if (out.queued >= limit || out.checked >= limit * 4) break;
    if (rec.gate?.outcome !== "hold" || rec.data?.company.found !== false || (rec.promptVersion ?? "") >= SITE_PROMPT_VERSION) continue;
    const hist = await deps.stores.research.forLead(rec.zohoLeadId, 1);
    if (hist[0] && hist[0].id !== rec.id) continue;
    const lead = await deps.crm.getLead(rec.zohoLeadId).catch(() => null);
    if (!lead) continue;
    const domain = triage(lead, deps.config).companyDomain;
    if (!siteWorthOpening(domain)) continue;
    out.checked++;
    if (!(await readCompanySite(deps.webFetch, domain)).length) continue;
    const r = await evaluateLead(deps, rec.zohoLeadId, { reason: "backfill", lead, force: true });
    if (r.status === "research_capped") break;
    if (r.status === "queued") out.queued++;
  }
  return out;
}

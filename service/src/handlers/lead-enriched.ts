/**
 * Handler for "lead.enriched" (spec §7, plan B3, B2 collision policy D13).
 * normalize -> validate -> dedupe -> collision policy -> ICP score -> route new records only.
 * Legacy/owned records are never re-routed and never get a status change; they go to the
 * lead-quality queue instead.
 */
import type { Deps, Handler } from "../deps.js";
import { EnrichedLeadInput, type Lead, type RecordRef } from "../schemas/canonical.js";
import type { EventEnvelope } from "../schemas/events.js";
import {
  chooseOwner, classifyMatch, fillBlanksPatch, normalizeEnrichedLead, scoreIcp, validateRequired, type RoutingState,
} from "../core/index.js";
import { createLeadAudited, updateLeadAudited, type WriteCtx } from "../services/writes.js";
import { managerId } from "../services/outreach.js";
import { makeEvent } from "../util/envelope.js";

export const ROUTING_STATE_KEY = "routing:state";
const ctx = (reason: string): WriteCtx => ({ actorType: "system", actorId: "sales-os", reason, source: "handler:lead.enriched" });

async function qualityReview(
  deps: Deps, sourceRecordId: string, record: RecordRef, title: string,
  payload: { reason: "ambiguous_match" | "invalid_record" | "adopt_legacy" | "existing_customer_contact"; input: unknown; candidates?: RecordRef[]; detail?: string },
  assigneeId?: string,
): Promise<void> {
  const assignee = assigneeId ?? (await managerId(deps));
  await deps.stores.reviews.create({
    kind: "lead_quality", record, title,
    ...(assignee ? { assigneeId: assignee } : {}),
    payload: { candidates: [], ...payload },
    idempotencyKey: `lq:${sourceRecordId}`,
  });
}

function leadFromInput(input: EnrichedLeadInput): Partial<Lead> {
  const p = input.person, c = input.company;
  const out: Partial<Lead> = {
    company: c.name, domain: c.domain, firstName: p.firstName, lastName: p.lastName, title: p.title, email: p.email,
    phone: p.phone, linkedinUrl: p.linkedinUrl, industry: c.industry, employeeCount: c.employeeCount, country: c.country,
  };
  for (const k of Object.keys(out) as (keyof Lead)[]) if (out[k] === undefined) delete out[k];
  return out;
}

/** Score, then disqualify / nurture / qualify+route. Resumable from new_enriched or an unowned qualified lead. */
async function scoreAndRoute(deps: Deps, lead: Lead, input: EnrichedLeadInput, event: EventEnvelope): Promise<void> {
  const icp = scoreIcp(input, deps.config.icp);
  if (!icp.qualified) {
    if (icp.failedGates.length > 0) {
      const reason = icp.failedGates.map((g) => g.reason).join("; ");
      await updateLeadAudited(deps, lead.id, { status: "disqualified", disqualificationReason: reason, icpFit: icp.score, priority: icp.priority }, ctx(`ICP hard gate failed: ${reason}`), lead);
    } else {
      const reason = `icp_score_below_threshold (${icp.score} < ${deps.config.icp.qualifyThreshold})`;
      await updateLeadAudited(deps, lead.id, { status: "nurture", nurtureReason: reason, icpFit: icp.score, priority: icp.priority }, ctx("ICP score below threshold (§18 -> Nurture)"), lead);
    }
    return;
  }
  let cur = lead;
  if (cur.status !== "qualified") {
    cur = await updateLeadAudited(deps, lead.id, { status: "qualified", icpFit: icp.score, priority: icp.priority }, ctx(`ICP qualified (score ${icp.score})`), lead);
  }

  const users = await deps.crm.listUsers();
  const active = await deps.crm.listActiveLeads();
  const openCounts: Record<string, number> = {};
  for (const l of active) if (l.ownerId) openCounts[l.ownerId] = (openCounts[l.ownerId] ?? 0) + 1;
  let state: RoutingState = { cursorByPool: {} };
  const raw = await deps.stores.kv.get(ROUTING_STATE_KEY);
  if (raw) { try { state = JSON.parse(raw) as RoutingState; } catch { /* reset cursor */ } }
  const routed = chooseOwner({ ...input.company, country: input.company.country, industry: input.company.industry }, deps.config.routing, users, state, openCounts);

  if (!routed.ownerId) {
    await qualityReview(deps, input.sourceRecordId, { type: "lead", id: cur.id }, `No owner available for ${cur.company}`,
      { reason: "invalid_record", input, detail: "no_owner_available" });
    return;
  }
  await deps.stores.kv.set(ROUTING_STATE_KEY, JSON.stringify(routed.nextState));
  await updateLeadAudited(deps, cur.id, { ownerId: routed.ownerId, status: "assigned" }, ctx(`Routed via pool ${routed.pool}`), cur);
  await deps.bus.publish(makeEvent(deps, {
    type: "lead.assigned", source: "system", object: { type: "lead", id: cur.id },
    key: `lead:${cur.id}:owner:${routed.ownerId}`, data: { ownerId: routed.ownerId, causedBy: event.event_id },
  }));
}

export const handle: Handler = async (deps, event) => {
  const rawInput = (event.data as { input?: unknown }).input;
  const parsed = EnrichedLeadInput.safeParse(rawInput);
  const srcId = (rawInput as { sourceRecordId?: unknown } | undefined)?.sourceRecordId;
  const sourceRecordId = typeof srcId === "string" && srcId ? srcId : event.object_id;
  if (!parsed.success) {
    await qualityReview(deps, sourceRecordId, { type: "lead", id: event.object_id || sourceRecordId }, "Invalid enriched record",
      { reason: "invalid_record", input: rawInput, detail: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    return;
  }
  const input = normalizeEnrichedLead(parsed.data);
  const missing = validateRequired(input, deps.config.icp.requiredFields);
  if (missing.length > 0) {
    await qualityReview(deps, input.sourceRecordId, { type: "lead", id: event.object_id || input.sourceRecordId }, "Enriched record is missing required fields",
      { reason: "invalid_record", input, detail: `missing: ${missing.join(", ")}` });
    return;
  }

  const matches = await deps.crm.findMatches({
    ...(input.person.email ? { email: input.person.email } : {}),
    ...(input.person.linkedinUrl ? { linkedinUrl: input.person.linkedinUrl } : {}),
    lastName: input.person.lastName,
    ...(input.company.domain ? { domain: input.company.domain } : {}),
    company: input.company.name,
  });
  const openOppAccounts = new Set<string>();
  for (const accId of new Set(matches.contacts.map((c) => c.accountId).filter((x): x is string => !!x))) {
    if ((await deps.crm.openOpportunitiesForAccount(accId)).length > 0) openOppAccounts.add(accId);
  }
  const decision = classifyMatch(input, matches, openOppAccounts);
  const name = [input.person.firstName, input.person.lastName].filter(Boolean).join(" ");

  switch (decision.kind) {
    case "new": {
      const lead = await createLeadAudited(deps, {
        ...leadFromInput(input), company: input.company.name, lastName: input.person.lastName,
        source: input.source, sourceRecordId: input.sourceRecordId, enrichedAt: input.enrichedAt,
        status: "new_enriched", salesOsManaged: true, converted: false, consent: { emailOptOut: false, whatsappConsent: false },
      }, ctx("New enriched lead"));
      await scoreAndRoute(deps, lead, input, event);
      return;
    }
    case "update_managed": {
      const existing = await deps.crm.getLead(decision.leadId);
      if (!existing) throw new Error(`lead ${decision.leadId} vanished`);
      const patch = fillBlanksPatch(existing, leadFromInput(input));
      const updated = Object.keys(patch).length > 0
        ? await updateLeadAudited(deps, existing.id, patch, ctx("Re-enrichment: fill blanks only (D13)"), existing)
        : existing;
      // Resume an interrupted earlier run; never re-route an owned lead.
      if (!updated.ownerId && (updated.status === "new_enriched" || updated.status === "qualified")) await scoreAndRoute(deps, updated, input, event);
      return;
    }
    case "adopt_legacy":
      await qualityReview(deps, input.sourceRecordId, { type: "lead", id: decision.leadId }, `Adopt legacy lead into Sales OS? ${name} (${input.company.name})`,
        { reason: "adopt_legacy", input, candidates: [{ type: "lead", id: decision.leadId }] }, decision.ownerId);
      return;
    case "existing_contact": {
      const owner = matches.contacts.find((c) => c.id === decision.contactId)?.ownerId;
      await qualityReview(deps, input.sourceRecordId, { type: "contact", id: decision.contactId }, `Enriched person is an existing contact: ${name}`,
        { reason: "existing_customer_contact", input, candidates: [{ type: "contact", id: decision.contactId }],
          detail: decision.hasOpenOpportunity ? "account has an open opportunity" : "no open opportunity on the account" }, owner);
      return;
    }
    case "ambiguous":
      await qualityReview(deps, input.sourceRecordId, decision.candidates[0] ?? { type: "lead", id: input.sourceRecordId }, `Ambiguous match for ${name} (${input.company.name})`,
        { reason: "ambiguous_match", input, candidates: decision.candidates, detail: decision.reason });
      return;
  }
};

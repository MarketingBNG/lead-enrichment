/**
 * Applies human-approved discovery facts to the CRM (spec §9 steps 7-10, AC6).
 * Nothing extracted from a call reaches the CRM before this runs.
 */
import type { Deps } from "../deps.js";
import { DiscoveryFacts, type Confidence, type Lead, type Opportunity, type RecordRef } from "../schemas/canonical.js";
import { DiscoveryFactsPayload, type ExtractedField, type ReviewItem } from "../schemas/review.js";
import { discoveryFollowUpTask, inferStageCandidate, type StageSignals } from "../core/index.js";
import { makeEvent } from "../util/envelope.js";
import { addNoteAudited, convertLeadAudited, upsertConversationAudited, updateOpportunityAudited } from "./writes.js";
import { ensureNextAction } from "./next-action.js";
import { ensureTask, humanCtx, shortHash, supersedePending } from "../review/common.js";
import { opportunityForConvertedLead } from "../review/resolve.js";
import { NotFoundError, ReviewValidationError } from "../review/errors.js";

export type DiscoveryDeps = Pick<Deps, "crm" | "stores" | "env" | "clock" | "config" | "ids" | "bus" | "log">;

const FIELD_KEYS = new Set(Object.keys(DiscoveryFacts.shape));
const CONF_RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };
const NO_SIGNALS: StageSignals = { proposalSent: false, demoDone: false, termsDiscussed: false, commitment: false, lostSignal: false };

export interface ResolvedFacts { facts: Partial<DiscoveryFacts>; included: string[]; confidence?: Confidence; invalid: string[] }

/**
 * Which facts to write: `edits.include` (the fields the human ticked) or, by default, every field
 * that does not require validation. `edits.fields[field]` overrides the extracted value.
 * Each value is validated against the canonical schema; invalid ones are reported in `invalid`.
 */
export function resolveDiscoveryFacts(item: Pick<ReviewItem, "payload">, edits: Record<string, unknown> | undefined): ResolvedFacts {
  const payload = DiscoveryFactsPayload.parse(item.payload);
  const byField = new Map<string, ExtractedField>(payload.fields.map((f) => [f.field, f]));
  const overrides = (edits?.fields && typeof edits.fields === "object" ? edits.fields : {}) as Record<string, unknown>;
  const include = Array.isArray(edits?.include)
    ? (edits!.include as unknown[]).map(String)
    : payload.fields.filter((f) => !f.requiresValidation).map((f) => f.field);
  const facts: Record<string, unknown> = {};
  const invalid: string[] = [];
  const included: string[] = [];
  let confidence: Confidence | undefined;
  for (const key of include) {
    if (!FIELD_KEYS.has(key)) { invalid.push(key); continue; }
    const value = key in overrides ? overrides[key] : byField.get(key)?.value;
    if (value === undefined || value === null || value === "") continue;
    const shape = DiscoveryFacts.shape[key as keyof typeof DiscoveryFacts.shape];
    const parsed = shape.safeParse(value);
    if (!parsed.success) { invalid.push(key); continue; }
    facts[key] = parsed.data;
    included.push(key);
    // Human-edited values count as high confidence.
    const c: Confidence = key in overrides ? "high" : byField.get(key)?.confidence ?? "high";
    if (!confidence || CONF_RANK[c] < CONF_RANK[confidence]) confidence = c;
  }
  return { facts: facts as Partial<DiscoveryFacts>, included, ...(confidence ? { confidence } : {}), invalid };
}

function signalsOf(payload: Record<string, unknown>): StageSignals {
  const s = payload.stageSignals;
  if (!s || typeof s !== "object") return NO_SIGNALS;
  const o = s as Record<string, unknown>;
  return {
    proposalSent: o.proposalSent === true, demoDone: o.demoDone === true, termsDiscussed: o.termsDiscussed === true,
    commitment: o.commitment === true, lostSignal: o.lostSignal === true,
  };
}

export const dealNameFor = (lead: Pick<Lead, "company" | "firstName" | "lastName">): string =>
  `${lead.company} - ${[lead.firstName, lead.lastName].filter(Boolean).join(" ")}`;

/** Convert a lead (once) and return its opportunity id. Supersedes the other pending conversion proposals. */
export async function convertOrFindOpportunity(
  deps: DiscoveryDeps, leadId: string, dealName: string | undefined, by: string, reason: string, exceptReviewId?: string,
): Promise<{ opportunityId: string; converted: boolean }> {
  const lead = await deps.crm.getLead(leadId);
  if (!lead) throw new NotFoundError(`lead ${leadId} not found`);
  let opportunityId: string;
  let converted = false;
  if (lead.converted) {
    const opp = await opportunityForConvertedLead(deps, lead);
    if (!opp) throw new NotFoundError(`lead ${leadId} is converted but its opportunity could not be found`);
    opportunityId = opp.id;
  } else {
    const r = await convertLeadAudited(deps, leadId, dealName ?? dealNameFor(lead), humanCtx(by, "review:lead_conversion", reason));
    opportunityId = r.opportunityId;
    converted = true;
  }
  const forLead = (r: ReviewItem) => r.record.type === "lead" && r.record.id === leadId;
  await supersedePending(deps, "lead_conversion", forLead, exceptReviewId);
  await supersedePending(deps, "discovery_facts", (r) => forLead(r) && r.payload.proposedConversion === true, exceptReviewId);
  return { opportunityId, converted };
}

export interface DiscoveryApplyResult {
  opportunityId: string;
  converted: boolean;
  appliedFields: string[];
  nextActionTaskId?: string;
  stageCandidate: { to: string; evidence: string } | null;
}

export async function applyApprovedDiscovery(
  deps: DiscoveryDeps, item: ReviewItem, edits: Record<string, unknown> | undefined, by: string,
): Promise<DiscoveryApplyResult> {
  const payload = DiscoveryFactsPayload.parse(item.payload);
  const raw = item.payload;
  const resolved = resolveDiscoveryFacts(item, edits);
  if (resolved.invalid.length) throw new ReviewValidationError(`invalid discovery values: ${resolved.invalid.join(", ")}`, { invalid: resolved.invalid });
  const ctx = humanCtx(by, "review:discovery_facts", `discovery facts approved (review ${item.id})`);

  // 1. Resolve (or create through conversion) the opportunity.
  let opportunityId: string;
  let converted = false;
  if (item.record.type === "opportunity") opportunityId = item.record.id;
  else if (item.record.type === "lead") {
    const lead = await deps.crm.getLead(item.record.id);
    if (!lead) throw new NotFoundError(`lead ${item.record.id} not found`);
    if (!payload.proposedConversion && !lead.converted) {
      throw new ReviewValidationError("discovery facts for an unconverted lead require proposedConversion");
    }
    const r = await convertOrFindOpportunity(deps, lead.id, undefined, by, `converted on discovery approval (review ${item.id})`, item.id);
    opportunityId = r.opportunityId;
    converted = r.converted;
  } else throw new ReviewValidationError(`discovery facts cannot be applied to a ${item.record.type}`);

  const oppRef: RecordRef = { type: "opportunity", id: opportunityId };
  let opp: Opportunity | null = await deps.crm.getOpportunity(opportunityId);
  if (!opp) throw new NotFoundError(`opportunity ${opportunityId} not found`);

  // 2. Write only the included facts.
  if (resolved.included.length) {
    opp = await updateOpportunityAudited(deps, opportunityId, {
      discovery: resolved.facts, ...(resolved.confidence ? { discoveryConfidence: resolved.confidence } : {}),
    }, ctx, opp);
  }

  // 3. Note with summary and action items; conversation record.
  const body = [payload.summary, payload.actionItems.length ? `\nAction items:\n${payload.actionItems.map((a) => `- ${a}`).join("\n")}` : ""].join("");
  const providerRef = typeof raw.providerRef === "string" ? raw.providerRef : payload.conversationId;
  const meetingTime = typeof raw.meetingTime === "string" ? raw.meetingTime : deps.clock.now().toISOString();
  await addNoteAudited(deps, oppRef, `Discovery call summary (${meetingTime.slice(0, 10)})`, body, ctx);
  await upsertConversationAudited(deps, oppRef, {
    opportunityId, providerRef, meetingTime, summary: payload.summary, confidence: resolved.confidence ?? opp.discoveryConfidence ?? "low",
  }, ctx);
  const existing = await deps.stores.conversations.byProviderRef(providerRef);
  await deps.stores.conversations.upsert({
    id: existing?.id ?? payload.conversationId, providerRef, meetingTime, linked: oppRef,
    ...(existing?.transcriptUrl ? { transcriptUrl: existing.transcriptUrl } : {}),
    summary: payload.summary, extraction: existing?.extraction ?? null,
  });

  // 4. Next action: the agreed next step, else the SLA discovery follow-up. Task first, then mirror.
  const now = deps.clock.now();
  const owner = opp.ownerId ?? item.assigneeId ?? by;
  const facts = resolved.facts;
  const t = facts.nextStep || facts.nextActionAt
    ? {
      subject: facts.nextStep ?? "Discovery next step", type: "discovery_next_step",
      dueAt: facts.nextActionAt ?? discoveryFollowUpTask(oppRef, owner, now, deps.config.sla).dueAt,
      ownerId: owner, linked: oppRef, source: "human" as const, rationale: "Next step agreed on the discovery call.",
    }
    : discoveryFollowUpTask(oppRef, owner, now, deps.config.sla);
  const task = await ensureTask(deps, t, ctx);
  opp = await updateOpportunityAudited(deps, opportunityId, { nextAction: task.subject, nextActionAt: task.dueAt }, ctx, opp);
  await ensureNextAction(deps, oppRef, ctx);

  // 5. Stage candidate (suggestion only; a human approves any stage change).
  const cand = inferStageCandidate(opp, facts, signalsOf(raw));
  if (cand) {
    await deps.bus.publish(makeEvent(deps, {
      type: "opportunity.stage_candidate", source: "system", object: oppRef,
      key: `stgc:${opportunityId}:${cand.to}:${shortHash(cand.evidence)}:${item.id}`,
      data: { opportunityId, to: cand.to, evidence: cand.evidence },
    }));
  }
  await deps.bus.publish(makeEvent(deps, {
    type: "crm.updated", source: "system", object: oppRef, key: `crm:df:${item.id}`,
    data: { reason: "discovery_facts_approved", reviewId: item.id, fields: resolved.included },
  }));
  return { opportunityId, converted, appliedFields: resolved.included, nextActionTaskId: task.id, stageCandidate: cand };
}

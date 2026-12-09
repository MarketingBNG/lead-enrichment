/**
 * Handler for "call.completed" (spec §7, §9; AC5, AC6).
 * Fetch the Fireflies meeting, resolve the record, extract discovery facts with the LLM, drop any
 * field whose evidence quote is not in the transcript, and queue a discovery_facts review.
 * NOTHING is written to the CRM here: facts reach Zoho only after human approval.
 */
import type { Deps, Handler } from "../deps.js";
import { TransientError, type TranscriptSentence } from "../ports/index.js";
import { DiscoveryExtractionLlmOutput } from "../schemas/llm.js";
import type { RecordRef } from "../schemas/canonical.js";
import { flagForValidation, type RawExtractedField } from "../core/index.js";
import { buildDiscoveryExtractionPrompt, PROMPT_VERSION } from "../adapters/llm/prompts.js";
import { resolveByEmails, type Resolution } from "../review/resolve.js";
import { firstManagerId, notifySafe, reviewUrl } from "../review/common.js";
import { allocIsOpen, loadAll as loadAllocations, loadConfig as loadAllocConfig } from "../services/allocation.js";

/**
 * Who should get a lead's reviews: the rep Sales OS allocated it to (their Zoho user id, else email, the same key
 * ownerKey() gives them at sign-in), falling back to the Zoho owner. Best effort: any failure falls back to the owner.
 */
export async function effectiveOwnerId(deps: Deps, leadId: string, zohoOwnerId: string | undefined): Promise<string | undefined> {
  try {
    const a = (await loadAllocations(deps))[leadId];
    if (a && allocIsOpen(a)) {
      const rep = (await loadAllocConfig(deps)).reps.find((r) => r.key === a.rep);
      // A signed-in rep is matched by Zoho user id, so an email-only rep resolves to their CRM id by email (same as outreach).
      let key = rep?.zohoUserId;
      if (!key && rep?.email) {
        const email = rep.email.trim().toLowerCase();
        key = (await deps.crm.listUsers().catch(() => [])).find((u) => u.active !== false && u.email?.trim().toLowerCase() === email)?.id ?? email;
      }
      if (key) return key;
    }
  } catch (e) {
    deps.log.warn({ leadId, err: e instanceof Error ? e.message : String(e) }, "allocation owner lookup failed; using Zoho owner");
  }
  return zohoOwnerId;
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** §2.2: keep only evidence quotes that appear verbatim (case-insensitive) in the transcript; drop fields left with none. */
export function verifyEvidence(fields: RawExtractedField[], sentences: TranscriptSentence[]): { kept: RawExtractedField[]; dropped: string[] } {
  const transcript = norm(sentences.map((s) => s.text).join(" "));
  const kept: RawExtractedField[] = [];
  const dropped: string[] = [];
  for (const f of fields) {
    if (f.value === null || f.value === undefined) continue;
    const evidence = (f.evidence ?? []).filter((e) => {
      const q = norm(e.quote ?? "");
      return q.length > 0 && transcript.includes(q);
    });
    if (evidence.length === 0) { dropped.push(f.field); continue; }
    kept.push({ ...f, evidence });
  }
  return { kept, dropped };
}

/** "27 Nov, 2:05 pm" in the business time zone, plus "12 min" when the length is known. */
export function callWhen(timezone: string, meetingTime: string, durationSeconds?: number): string {
  const d = new Date(meetingTime);
  let when = "time unknown";
  if (!Number.isNaN(d.getTime()) && d.getTime() > 0) {
    try {
      when = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(d);
    } catch { when = d.toISOString().slice(0, 16).replace("T", " ") + " UTC"; }
  }
  const mins = durationSeconds && durationSeconds > 0 ? Math.max(1, Math.round(durationSeconds / 60)) : 0;
  return mins ? `${when}, ${mins} min` : when;
}

/** Leads whose phone matches an attendee phone (last 10 digits), open leads first. */
async function leadsByPhone(deps: Deps, phones: string[] | undefined) {
  const digits = (phones ?? []).map((p) => p.replace(/\D/g, "")).filter((d) => d.length >= 10);
  if (!digits.length) return [];
  const found = (await deps.stores.leadMirror?.byPhoneDigits(digits)) ?? [];
  return found.sort((a, b) => Number(!!a.converted) - Number(!!b.converted) || Number(b.salesOsManaged) - Number(a.salesOsManaged));
}

async function unmatched(deps: Deps, providerRef: string, detail: string, input: unknown, candidates: RecordRef[] = [], reason: "ambiguous_match" | "existing_customer_contact" = "ambiguous_match") {
  const mgr = await firstManagerId(deps);
  const item = await deps.stores.reviews.create({
    kind: "lead_quality",
    record: { type: "conversation", id: providerRef },
    ...(mgr ? { assigneeId: mgr } : {}),
    title: `Unlinked call: ${detail}`,
    payload: { reason, input, candidates, detail },
    idempotencyKey: `lq:call:${providerRef}`,
  });
  await notifySafe(deps, mgr, `A finished call could not be matched to a lead or deal: ${detail}. Open it and pick the right one.`, reviewUrl(deps, item.id));
}

/** How long to wait for Fireflies to finish a transcript (long calls can take over an hour), and how often to ask. */
export const TRANSCRIPT_WAIT_MS = 90 * 60_000;
export const TRANSCRIPT_RETRY_MS = 25 * 60_000;

export const handle: Handler = async (deps, event) => {
  const providerRef = String(event.data.providerRef ?? event.object_id ?? "");
  if (!providerRef) throw new Error("call.completed: missing providerRef");
  const meeting = await deps.fireflies.getMeeting(providerRef);
  if (!meeting || meeting.sentences.length === 0) {
    // Still being transcribed: ask again later. Past the wait (5 tries ~25 min apart fit inside it), Fireflies has no
    // transcript to give: the recording was deleted, is private, or nobody spoke. Nothing to do, so this is not a failure.
    const waited = deps.clock.now().getTime() - Date.parse(event.occurred_at);
    if (Number.isFinite(waited) && waited >= TRANSCRIPT_WAIT_MS) {
      deps.log.info({ providerRef, found: !!meeting, waitedMin: Math.round(waited / 60_000) }, "call.completed: Fireflies has no transcript (deleted, private or silent); nothing to do");
      return;
    }
    throw new TransientError(`call.completed: transcript ${providerRef} not ready`, TRANSCRIPT_RETRY_MS);
  }

  let res: Resolution = await resolveByEmails(deps, meeting.attendeeEmails);
  // Phone calls rarely carry an email: match by phone number (digits only) to an open lead before giving up.
  if (res.kind === "unmatched") {
    const byPhone = (await leadsByPhone(deps, meeting.attendeePhones)).find((l) => !l.converted);
    if (byPhone) res = { kind: "lead", ref: { type: "lead", id: byPhone.id }, lead: byPhone };
  }
  const meetingInfo = {
    providerRef, title: meeting.title, meetingTime: meeting.meetingTime, attendeeEmails: meeting.attendeeEmails,
    ...(meeting.durationSeconds ? { durationSeconds: meeting.durationSeconds } : {}),
  };
  const when = callWhen(deps.config.sla.timezone, meeting.meetingTime, meeting.durationSeconds);
  if (res.kind === "unmatched") {
    // No outside attendee and no candidate record: nobody could act on a review, so none is made.
    if (res.externalEmails.length === 0) {
      deps.log.info({ providerRef, title: meeting.title }, "call.completed: no attendee email and no phone match, no review created");
      return;
    }
    return unmatched(deps, providerRef, when, meetingInfo);
  }
  if (res.kind === "contact_only") {
    return unmatched(deps, providerRef, `${when} (existing contact, no open deal)`, meetingInfo,
      res.contacts.map((c) => ({ type: "contact" as const, id: c.id })), "existing_customer_contact");
  }

  const resolved = res;
  const isLead = resolved.kind === "lead";
  const ownerId = resolved.kind === "lead" ? resolved.lead.ownerId : resolved.opportunity.ownerId;
  const knownFacts = resolved.kind === "lead" ? {} : resolved.opportunity.discovery;

  const p = buildDiscoveryExtractionPrompt({
    meetingTitle: meeting.title, meetingTime: meeting.meetingTime, attendees: meeting.attendeeEmails,
    sentences: meeting.sentences, ...(meeting.summary ? { providerSummary: meeting.summary } : {}), knownFacts,
  });
  const out = await deps.llm.structured({ task: "discovery_extraction", system: p.system, prompt: p.prompt, schema: DiscoveryExtractionLlmOutput });

  const { kept, dropped } = verifyEvidence(out.fields as RawExtractedField[], meeting.sentences);
  if (dropped.length) deps.log.warn({ providerRef, dropped }, "discovery extraction: dropped fields with unverifiable evidence");
  const fields = flagForValidation(kept, deps.config.policy);

  const existing = await deps.stores.conversations.byProviderRef(providerRef);
  const conversationId = existing?.id ?? deps.ids.next("conv");
  await deps.stores.conversations.upsert({
    id: conversationId, providerRef, meetingTime: meeting.meetingTime, linked: res.ref,
    ...(meeting.transcriptUrl ? { transcriptUrl: meeting.transcriptUrl } : {}),
    summary: out.summary,
    extraction: {
      fields, droppedFields: dropped, summary: out.summary, actionItems: out.actionItems, stageSignals: out.stageSignals,
      promptVersion: PROMPT_VERSION,
      ...(deps.config.policy.transcripts.storeRaw ? { sentences: meeting.sentences } : {}),
    },
  });

  const reviewOwner = resolved.kind === "lead" ? await effectiveOwnerId(deps, resolved.lead.id, ownerId) : ownerId;
  const assignee = reviewOwner ?? (await firstManagerId(deps));
  const item = await deps.stores.reviews.create({
    kind: "discovery_facts",
    record: res.ref,
    ...(assignee ? { assigneeId: assignee } : {}),
    title: `Discovery facts from "${meeting.title}"`,
    payload: {
      conversationId, fields, summary: out.summary, actionItems: out.actionItems,
      proposedConversion: isLead, stageSignals: out.stageSignals, providerRef,
      meetingTime: meeting.meetingTime, meetingTitle: meeting.title, droppedFields: dropped, promptVersion: PROMPT_VERSION,
    },
    idempotencyKey: `df:${providerRef}`,
  });
  await notifySafe(deps, assignee, `Review discovery facts from "${meeting.title}"`, reviewUrl(deps, item.id));
};

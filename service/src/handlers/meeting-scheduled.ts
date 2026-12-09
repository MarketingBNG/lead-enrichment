/**
 * Handler for "meeting.scheduled" (spec §7, §8; plan B2/B3).
 * data: { eventId, attendeeEmails: string[], startAt, ref? }
 * Resolves the record, builds the pre-call brief, notifies the owner, proposes lead conversion
 * (a lead_conversion review; conversion itself is human-confirmed) or flags an unlinked meeting.
 */
import type { Handler } from "../deps.js";
import { RecordRef } from "../schemas/canonical.js";
import type { Lead } from "../schemas/canonical.js";
import { buildPreCallBrief } from "../services/brief.js";
import { dealNameFor } from "../services/discovery.js";
import { resolveByEmails, type Resolution } from "../review/resolve.js";
import { briefUrl, firstManagerId, notifySafe, reviewUrl } from "../review/common.js";

export const handle: Handler = async (deps, event) => {
  const d = event.data;
  const eventId = String(d.eventId ?? event.object_id);
  const startAt = typeof d.startAt === "string" ? d.startAt : undefined;
  const emails = Array.isArray(d.attendeeEmails) ? d.attendeeEmails.map(String) : [];

  let res: Resolution;
  const given = RecordRef.safeParse(d.ref);
  if (given.success && given.data.type === "lead") {
    const lead = await deps.crm.getLead(given.data.id);
    res = lead && !lead.converted ? { kind: "lead", ref: given.data, lead } : await resolveByEmails(deps, emails);
  } else if (given.success && given.data.type === "opportunity") {
    const opp = await deps.crm.getOpportunity(given.data.id);
    res = opp ? { kind: "opportunity", ref: given.data, opportunity: opp } : await resolveByEmails(deps, emails);
  } else res = await resolveByEmails(deps, emails);

  if (res.kind === "unmatched" || res.kind === "contact_only") {
    const mgr = await firstManagerId(deps);
    const item = await deps.stores.reviews.create({
      kind: "lead_quality",
      record: { type: "event", id: eventId },
      ...(mgr ? { assigneeId: mgr } : {}),
      title: `Unlinked meeting ${startAt ?? ""}`.trim(),
      payload: {
        reason: res.kind === "contact_only" ? "existing_customer_contact" : "ambiguous_match",
        input: { eventId, attendeeEmails: emails, startAt },
        candidates: res.kind === "contact_only" ? res.contacts.map((c) => ({ type: "contact", id: c.id })) : [],
        detail: "No lead or open deal matched the meeting attendees.",
      },
      idempotencyKey: `lq:mtg:${eventId}`,
    });
    await notifySafe(deps, mgr, "A scheduled meeting could not be matched to a lead or deal. Open it and pick the right one.", reviewUrl(deps, item.id));
    return;
  }

  const ref = res.ref;
  const ownerId = res.kind === "lead" ? res.lead.ownerId : res.opportunity.ownerId;
  try {
    await buildPreCallBrief(deps, ref);
  } catch (err) {
    // The brief is regenerated on demand by the console; a failure here must not block the rest.
    deps.log.warn({ err: String(err), ref }, "meeting.scheduled: brief generation failed");
  }
  const who = res.kind === "lead" ? `${[res.lead.firstName, res.lead.lastName].filter(Boolean).join(" ")} (${res.lead.company})` : res.opportunity.name;
  await notifySafe(deps, ownerId ?? (await firstManagerId(deps)), `Meeting ${startAt ? `at ${startAt} ` : ""}with ${who}: call prep is ready`, briefUrl(deps, ref));

  if (res.kind === "lead") {
    const lead: Lead = res.lead;
    const mgr = ownerId ?? (await firstManagerId(deps));
    await deps.stores.reviews.create({
      kind: "lead_conversion",
      record: ref,
      ...(mgr ? { assigneeId: mgr } : {}),
      title: `Convert ${who} to a deal at Discovery?`,
      payload: { leadId: lead.id, dealName: dealNameFor(lead), meetingId: eventId },
      idempotencyKey: `conv:${lead.id}`,
    });
  }
};

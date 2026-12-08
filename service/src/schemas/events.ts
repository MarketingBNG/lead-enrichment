/** Canonical event envelope (spec §12.1) and the internal event catalogue (§7). */
import { z } from "zod";
import { IsoDateTime, RecordType } from "./canonical.js";

export const EventType = z.enum([
  "lead.enriched",
  "lead.assigned",
  "outreach.ready",
  "outreach.response",
  "followup.due",
  "meeting.scheduled",
  "call.completed",
  "opportunity.stage_candidate",
  "opportunity.won",
  "opportunity.lost",
  "record.stale",
  // internal
  "review.approved",
  "review.rejected",
  "crm.updated",
  "enrichment.requested",
  "research.requested",
  "dialer.notify",
]);
export type EventType = z.infer<typeof EventType>;

export const EventSource = z.enum(["apollo", "clay", "fireflies", "zoho", "console", "scheduler", "system"]);
export type EventSource = z.infer<typeof EventSource>;

export const EventEnvelope = z.object({
  event_id: z.string().min(1),
  event_type: EventType,
  occurred_at: IsoDateTime,
  source: EventSource,
  object_type: RecordType,
  object_id: z.string(),
  idempotency_key: z.string().min(1),
  payload_version: z.literal("1.0"),
  data: z.record(z.string(), z.unknown()),
});
export type EventEnvelope = z.infer<typeof EventEnvelope>;

export const EventStatus = z.enum(["received", "processing", "done", "failed", "dead_lettered", "skipped_duplicate"]);
export type EventStatus = z.infer<typeof EventStatus>;

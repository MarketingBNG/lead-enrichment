/**
 * Fireflies webhook verification.
 * Docs: https://docs.fireflies.ai/graphql-api/webhooks
 * Header "x-hub-signature" = hex HMAC-SHA256 of the raw body keyed with the webhook secret.
 * A "sha256=" prefix is tolerated. // VERIFY
 * Payload: { meetingId, eventType: "Transcription completed", clientReferenceId? }
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const FIREFLIES_SIGNATURE_HEADER = "x-hub-signature";

export function verifyFirefliesSignature(
  rawBody: string,
  signatureHeader: string | string[] | undefined | null,
  secret: string,
): boolean {
  if (!secret) return false;
  const h = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (typeof h !== "string" || !h) return false;
  const given = h.trim().replace(/^sha256=/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  return timingSafeEqual(Buffer.from(given, "hex"), expected);
}

export type FirefliesWebhookParse =
  | { ok: true; meetingId: string; eventType: string; clientReferenceId?: string }
  | { ok: false; error: string };

export function parseFirefliesWebhook(body: unknown): FirefliesWebhookParse {
  if (!body || typeof body !== "object") return { ok: false, error: "body must be an object" };
  const b = body as Record<string, unknown>;
  const meetingId = b.meetingId ?? b.meeting_id;
  if (typeof meetingId !== "string" || !meetingId) return { ok: false, error: "meetingId missing" };
  const eventType = typeof b.eventType === "string" ? b.eventType : typeof b.event_type === "string" ? b.event_type : "unknown";
  const ref = b.clientReferenceId;
  return { ok: true, meetingId, eventType, ...(typeof ref === "string" && ref ? { clientReferenceId: ref } : {}) };
}

/** True when the event means a transcript is ready to fetch. */
export function isTranscriptionComplete(eventType: string): boolean {
  return /transcription\s*complete/i.test(eventType);
}

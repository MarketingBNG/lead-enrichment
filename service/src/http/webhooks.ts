/**
 * Inbound webhooks (no session; each authenticated by a shared secret).
 * - /webhooks/clay       header x-clay-secret (new prospects -> lead.enriched; stored locally, never created in Zoho)
 * - /webhooks/clay/enrichment  header x-clay-secret (Clay table HTTP API column callback for a Sales OS request)
 * - /webhooks/fireflies  HMAC of the RAW body
 * - /webhooks/zoho/:event?token=
 * Bodies are never logged (they carry personal data and, for Fireflies, transcript ids).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { parseClayRow, verifyClaySecret } from "../adapters/clay/index.js";
import { FIREFLIES_SIGNATURE_HEADER, isTranscriptionComplete, parseFirefliesWebhook, verifyFirefliesSignature } from "../adapters/fireflies/webhook.js";
import { canonicalStage } from "../core/index.js";
import type { Deps } from "../deps.js";
import type { RecordRef, RecordType } from "../schemas/canonical.js";
import type { WriteCtx } from "../services/writes.js";
import { ensureNextAction } from "../services/next-action.js";
import { makeEvent } from "../util/envelope.js";
import { HttpError } from "./types.js";
import { hasFields, normalizeClayPayload } from "../enrichment/normalize.js";

export const ZOHO_WEBHOOK_EVENTS = ["owner-changed", "stage-changed", "meeting-created", "email-received", "record-updated"] as const;
export type ZohoWebhookEvent = (typeof ZOHO_WEBHOOK_EVENTS)[number];

export function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/** Constant-time string comparison (hashes first so lengths never leak). */
export function safeEqual(given: string | undefined | null, expected: string | undefined | null): boolean {
  if (!given || !expected) return false;
  return timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(expected).digest());
}

function str(v: unknown): string | undefined {
  if (typeof v === "string" && v.trim()) return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return undefined;
}
/** Zoho lookups arrive as an id string, or an object {id, name}. */
function idOf(v: unknown): string | undefined {
  if (v && typeof v === "object" && !Array.isArray(v)) return str((v as Record<string, unknown>).id);
  return str(v);
}

/** Registers the raw-body JSON and form parsers for this (encapsulated) scope. */
function rawBodyParsers(app: FastifyInstance): void {
  app.removeContentTypeParser(["application/json"]);
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    const raw = typeof body === "string" ? body : body.toString("utf8");
    (req as FastifyRequest).rawBody = raw;
    if (!raw.trim()) return done(null, {});
    try { done(null, JSON.parse(raw)); } catch {
      done(Object.assign(new Error("invalid JSON body"), { statusCode: 400 }), undefined);
    }
  });
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (req, body, done) => {
    const raw = typeof body === "string" ? body : body.toString("utf8");
    (req as FastifyRequest).rawBody = raw;
    done(null, Object.fromEntries(new URLSearchParams(raw)));
  });
}

export function registerWebhooks(app: FastifyInstance, deps: Deps): void {
  const { env, config } = deps;
  rawBodyParsers(app);

  // ------------------------------------------------------------------ Clay
  app.post("/clay", async (req, reply) => {
    if (!env.CLAY_WEBHOOK_SECRET || !verifyClaySecret(req.headers["x-clay-secret"], env.CLAY_WEBHOOK_SECRET)) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    const raw = req.rawBody ?? JSON.stringify(req.body ?? null);
    const hash = sha256(raw);
    const parsed = parseClayRow(req.body, deps.clock.now());
    if (!parsed.ok) {
      // Never silently drop: park the row for a human (spec §11 lead_quality / invalid_record).
      const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      const company = str(body.company_name) ?? "unknown company";
      const item = await deps.stores.reviews.create({
        kind: "lead_quality",
        record: { type: "lead", id: `clay-invalid-${hash.slice(0, 16)}` },
        title: `Invalid Clay row (${company})`,
        payload: { reason: "invalid_record", input: req.body ?? null, candidates: [], detail: parsed.errors.join("; ") },
        idempotencyKey: `clay:invalid:${hash}`,
      });
      deps.log.warn({ reviewId: item.id, errors: parsed.errors.length }, "clay webhook: invalid row parked for review");
      return reply.code(400).send({ error: "invalid_record", errors: parsed.errors, reviewId: item.id });
    }
    const input = parsed.input;
    const sourceRecordId = input.sourceRecordId ?? hash.slice(0, 32);
    const evt = makeEvent(deps, {
      type: "lead.enriched", source: "clay",
      object: { type: "lead", id: sourceRecordId },
      key: `clay:${sourceRecordId}:${hash}`,
      data: { input },
    });
    await deps.bus.publish(evt);
    return reply.code(202).send({ accepted: true, eventId: evt.event_id });
  });

  // ------------------------------------------------------------------ Clay enrichment callback
  // Idempotent: a duplicate callback for a completed request is a 200 no-op. Unknown request_id => 404.
  app.post("/clay/enrichment", async (req, reply) => {
    if (!env.CLAY_WEBHOOK_SECRET || !verifyClaySecret(req.headers["x-clay-secret"], env.CLAY_WEBHOOK_SECRET)) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const requestId = str(body.request_id);
    if (!requestId) throw new HttpError(400, "request_id is required");
    const rec = await deps.stores.enrichment.get(requestId);
    if (!rec || rec.provider !== "clay" || (str(body.zoho_lead_id) !== undefined && str(body.zoho_lead_id) !== rec.zohoLeadId)) {
      return reply.code(404).send({ error: "unknown_request" });
    }
    if (rec.status !== "requested") return reply.code(200).send({ ok: true, duplicate: true, status: rec.status });
    const data = normalizeClayPayload(body);
    // Clay charges for the table run whether or not it finds data, so the credit is kept either way.
    const done = await deps.stores.enrichment.complete(rec.id, hasFields(data) ? { status: "done", data } : { status: "not_found", data });
    if (!done) return reply.code(200).send({ ok: true, duplicate: true });
    if (done.status === "done") await deps.stores.kv.set(`brief:lead:${rec.zohoLeadId}`, "");
    return reply.code(200).send({ ok: true, status: done.status });
  });

  // ------------------------------------------------------------------ Fireflies
  app.post("/fireflies", async (req, reply) => {
    const raw = req.rawBody ?? "";
    if (!env.FIREFLIES_WEBHOOK_SECRET || !verifyFirefliesSignature(raw, req.headers[FIREFLIES_SIGNATURE_HEADER], env.FIREFLIES_WEBHOOK_SECRET)) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    const p = parseFirefliesWebhook(req.body);
    if (!p.ok) throw new HttpError(400, p.error);
    if (!isTranscriptionComplete(p.eventType)) return reply.code(202).send({ accepted: false, ignored: p.eventType });
    const evt = makeEvent(deps, {
      type: "call.completed", source: "fireflies",
      object: { type: "conversation", id: p.meetingId },
      key: `fireflies:${p.meetingId}`,
      data: { meetingId: p.meetingId, providerRef: p.meetingId, ...(p.clientReferenceId ? { clientReferenceId: p.clientReferenceId } : {}) },
    });
    await deps.bus.publish(evt);
    return reply.code(202).send({ accepted: true, eventId: evt.event_id });
  });

  // ------------------------------------------------------------------ Zoho
  const moduleToType = new Map<string, RecordType>(
    (Object.entries(config.zoho.modules) as [RecordType | "note" | "call", string][])
      .filter(([k]) => k === "lead" || k === "contact" || k === "account" || k === "opportunity")
      .map(([k, v]) => [v.toLowerCase(), k as RecordType]),
  );
  const oppField = (canonical: string, fallback: string) => config.zoho.opportunityFields[canonical] ?? fallback;
  const sysCtx = (reason: string): WriteCtx => ({ actorType: "system", actorId: "zoho-webhook", reason, source: "zoho_webhook" });

  app.post<{ Params: { event: string }; Querystring: { token?: string } }>("/zoho/:event", async (req, reply) => {
    const event = req.params.event as ZohoWebhookEvent;
    if (!ZOHO_WEBHOOK_EVENTS.includes(event)) return reply.code(404).send({ error: "unknown_event" });
    if (!safeEqual(req.query.token, env.ZOHO_WEBHOOK_TOKEN)) return reply.code(401).send({ error: "unauthorized" });

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const id = str(body.id);
    if (!id) throw new HttpError(400, "id is required");
    const mod = str(body.module)?.toLowerCase();
    const typeFromModule = (dflt: RecordType): RecordType => (mod ? moduleToType.get(mod) ?? dflt : dflt);
    const now = deps.clock.now();
    // Per-occurrence discriminator: Zoho retries (same Modified_Time, or seconds apart) still dedupe, but a later
    // change back to an earlier value (owner A->B->A, deal reopened then won again) gets a fresh key.
    const occurrence = str(body.Modified_Time) ?? str(body.modified_time) ?? String(Math.floor(now.getTime() / 60_000));

    switch (event) {
      case "owner-changed": {
        const ownerId = idOf(body[config.zoho.leadFields.ownerId ?? "Owner"] ?? body.Owner ?? body.owner);
        if (!ownerId) throw new HttpError(400, "Owner is required");
        const type = typeFromModule("lead");
        if (type !== "lead") {
          await deps.stores.audit.append({
            record: { type, id }, action: `${type}.owner_changed_in_crm`, fields: { ownerId: { after: ownerId } },
            source: "zoho_webhook", workflowVersion: env.WORKFLOW_VERSION, actorType: "system", actorId: "zoho-webhook",
            reason: "Owner changed in Zoho",
          });
          return reply.code(202).send({ accepted: true, audited: true });
        }
        const evt = makeEvent(deps, {
          type: "lead.assigned", source: "zoho", object: { type: "lead", id },
          key: `zoho:lead:${id}:owner:${ownerId}:${occurrence}`, data: { ownerId, origin: "zoho" },
        });
        await deps.bus.publish(evt);
        return reply.code(202).send({ accepted: true, eventId: evt.event_id });
      }

      case "stage-changed": {
        const rawStage = str(body[oppField("stage", "Stage")]);
        if (!rawStage) throw new HttpError(400, "Stage is required");
        const stage = canonicalStage(rawStage, config.zoho);
        if (stage === "won" || stage === "lost") {
          const lossReason = str(body[oppField("lossReason", "Reason_For_Loss__s")]);
          const evt = makeEvent(deps, {
            type: stage === "won" ? "opportunity.won" : "opportunity.lost", source: "zoho",
            object: { type: "opportunity", id },
            key: `zoho:opportunity:${id}:stage:${stage}:${occurrence}`,
            data: { stage, zohoStage: rawStage, ...(lossReason ? { lossReason } : {}) },
          });
          await deps.bus.publish(evt);
          return reply.code(202).send({ accepted: true, eventId: evt.event_id });
        }
        // Not a terminal stage: record it, never force anything (spec: no silent stage changes).
        await deps.stores.audit.append({
          record: { type: "opportunity", id }, action: "opportunity.stage_changed_in_crm",
          fields: { stage: { after: stage ?? rawStage } }, source: "zoho_webhook", workflowVersion: env.WORKFLOW_VERSION,
          actorType: "system", actorId: "zoho-webhook", reason: "Stage changed in Zoho",
        });
        return reply.code(202).send({ accepted: true, audited: true });
      }

      case "meeting-created": {
        const evt = makeEvent(deps, {
          type: "meeting.scheduled", source: "zoho", object: { type: "event", id },
          key: `zoho:event:${id}:created`,
          data: {
            eventId: id,
            whatId: idOf(body.What_Id), whoId: idOf(body.Who_Id),
            startAt: str(body.Start_DateTime),
            participants: body.Participants ?? null,
          },
        });
        await deps.bus.publish(evt);
        return reply.code(202).send({ accepted: true, eventId: evt.event_id });
      }

      case "email-received": {
        const type = typeFromModule("lead");
        const messageId = str(body.message_id) ?? str(body.messageId) ?? str(body["message id"]);
        const evt = makeEvent(deps, {
          type: "outreach.response", source: "zoho", object: { type, id },
          key: `zoho:email:${type}:${id}:${messageId ?? `${sha256(req.rawBody ?? JSON.stringify(body))}:${occurrence}`}`,
          data: { channel: "email", receivedAt: now.toISOString(), ...(messageId ? { messageId } : {}), ...(str(body.from) ? { from: str(body.from) } : {}) },
        });
        await deps.bus.publish(evt);
        return reply.code(202).send({ accepted: true, eventId: evt.event_id });
      }

      case "record-updated": {
        const type = typeFromModule("lead");
        if (type !== "lead" && type !== "opportunity") return reply.code(202).send({ accepted: false, ignored: type });
        const ref: RecordRef = { type, id };
        const r = await ensureNextAction(deps, ref, sysCtx("Record updated in Zoho: next-action guarantee (§10)"));
        return reply.code(200).send({ ok: true, result: r.action });
      }
    }
  });
}

/**
 * Acceptance harness (spec §17, plan B8): drives the system the way production does.
 * HTTP webhooks and console API calls go through buildServer + fastify.inject with the REAL
 * review/brief services; fakes sit behind the ports; time is a fixed clock; events run on drain().
 */
import { createHmac } from "node:crypto";
import { expect } from "vitest";
import { buildServer } from "../../src/http/server.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { makeTestDeps, type MakeTestDepsOptions, type TestDeps } from "../helpers/deps.js";
import type { MeetingIntel } from "../../src/ports/index.js";
import type { ReviewItem, ReviewKind } from "../../src/schemas/review.js";

export const SECRETS = {
  CLAY_WEBHOOK_SECRET: "clay-secret-acceptance",
  FIREFLIES_WEBHOOK_SECRET: "ff-secret-acceptance",
  ZOHO_WEBHOOK_TOKEN: "zoho-token-acceptance",
};

export interface ClayRow {
  table?: string; row_id?: string; first_name?: string; last_name: string; title?: string; email?: string;
  company_name: string; company_domain?: string; industry?: string; employee_count?: number; country?: string;
}

/** A row that passes the ICP gates and qualifies (CFO, SaaS, US, 50 employees). */
export function clayRow(over: Partial<ClayRow> = {}): ClayRow {
  return {
    table: "leads", row_id: "r1", first_name: "Asha", last_name: "Patel", title: "CFO", email: "asha@acme.io",
    company_name: "Acme", company_domain: "acme.io", industry: "SaaS", employee_count: 50, country: "US", ...over,
  };
}

export const DISCOVERY_SENTENCES = [
  { speaker: "Priya Buyer", text: "Our main problem is that invoice reconciliation is fully manual today.", startSeconds: 12 },
  { speaker: "Riya Rep", text: "How soon would you want to fix that?", startSeconds: 30 },
  { speaker: "Priya Buyer", text: "We need something live within the next month.", startSeconds: 41 },
  { speaker: "Priya Buyer", text: "Our CFO has set aside budget for this.", startSeconds: 55 },
];

export function meeting(providerRef: string, attendeeEmails: string[], title = "Discovery call"): MeetingIntel {
  return {
    providerRef, title, meetingTime: "2026-03-01T09:00:00.000Z", attendeeEmails,
    summary: "Discussed invoice reconciliation.", actionItems: ["Send case study"], sentences: DISCOVERY_SENTENCES,
  };
}

export type Harness = ReturnType<typeof acceptance>;

export function acceptance(opts: MakeTestDepsOptions = {}) {
  const t: TestDeps = makeTestDeps({ ...opts, env: { ...SECRETS, ...opts.env } });
  // No `services` override: the production review/actions.ts + services/brief.ts bindings are used.
  const app = buildServer(t.deps, { dispatcher: t.dispatcher });
  const sessions = new Map<string, Record<string, string>>();

  async function login(userId: string): Promise<Record<string, string>> {
    const cached = sessions.get(userId);
    if (cached) return cached;
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    expect(r.statusCode).toBe(200);
    const c = r.cookies.find((x) => x.name === SESSION_COOKIE)!;
    const cookies = { [SESSION_COOKIE]: c.value };
    sessions.set(userId, cookies);
    return cookies;
  }

  async function api(as: string, method: "GET" | "POST", url: string, payload?: unknown) {
    return app.inject({ method, url, cookies: await login(as), ...(payload !== undefined ? { payload: payload as object } : {}) });
  }

  return {
    ...t,
    app,
    login,
    api,
    /** POST /webhooks/clay with the shared secret. */
    clay: (row: ClayRow | Record<string, unknown>) =>
      app.inject({ method: "POST", url: "/webhooks/clay", headers: { "x-clay-secret": SECRETS.CLAY_WEBHOOK_SECRET }, payload: row }),
    /** POST /webhooks/fireflies with an HMAC over the exact raw body. */
    firefliesHook: (meetingId: string, eventType = "Transcription completed") => {
      const raw = JSON.stringify({ meetingId, eventType });
      const sig = createHmac("sha256", SECRETS.FIREFLIES_WEBHOOK_SECRET).update(raw, "utf8").digest("hex");
      return app.inject({ method: "POST", url: "/webhooks/fireflies", headers: { "content-type": "application/json", "x-hub-signature": sig }, payload: raw });
    },
    /** POST /webhooks/zoho/:event?token=... */
    zoho: (event: string, body: Record<string, unknown>) =>
      app.inject({ method: "POST", url: `/webhooks/zoho/${event}?token=${SECRETS.ZOHO_WEBHOOK_TOKEN}`, payload: body }),
    reviews: (kind?: ReviewKind, status: ReviewItem["status"] = "pending") => t.deps.stores.reviews.list({ ...(kind ? { kind } : {}), status }),
    approve: (as: string, id: string, body: { edits?: Record<string, unknown>; note?: string } = {}) => api(as, "POST", `/api/reviews/${id}/approve`, body),
    reject: (as: string, id: string, note?: string) => api(as, "POST", `/api/reviews/${id}/reject`, note ? { note } : {}),
  };
}

/** Accept a webhook (2xx) and run every resulting event to completion. */
export async function deliver(h: Harness, res: Promise<{ statusCode: number; body: string }>): Promise<void> {
  const r = await res;
  expect(r.statusCode, r.body).toBeGreaterThanOrEqual(200);
  expect(r.statusCode, r.body).toBeLessThan(300);
  await h.drain();
}

/** Seed: account + contact + managed open deal at discovery owned by rep_1. */
export function seedDeal(h: Harness, over: Record<string, unknown> = {}) {
  const account = h.crm.addAccount({ name: "Acme Ltd", domain: "acme.example" });
  const contact = h.crm.addContact({ firstName: "Priya", lastName: "Buyer", email: "priya@acme.example", accountId: account.id, ownerId: "rep_1" });
  const opp = h.crm.addOpportunity({
    name: "Acme - reconciliation", accountId: account.id, contactId: contact.id, stage: "discovery", ownerId: "rep_1",
    salesOsManaged: true, nextAction: "Discovery follow-up", nextActionAt: "2026-03-05T05:30:00.000Z",
    stageEnteredAt: "2026-02-20T05:30:00.000Z", ...over,
  });
  return { account, contact, opp };
}

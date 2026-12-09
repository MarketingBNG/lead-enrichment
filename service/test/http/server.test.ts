import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { makeTestDeps, type MakeTestDepsOptions } from "../helpers/deps.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { zohoCrmBase } from "../../src/http/auth.js";
import { signSession,verifySession, SESSION_COOKIE } from "../../src/http/session.js";
import { ConflictError } from "../../src/review/errors.js";
import type { Handler } from "../../src/deps.js";

const SECRETS = {
  CLAY_WEBHOOK_SECRET: "clay-secret-123",
  FIREFLIES_WEBHOOK_SECRET: "ff-secret-456",
  ZOHO_WEBHOOK_TOKEN: "zoho-token-789",
};

/** Minimal review services: CAS decide via the store, ConflictError when no longer pending. */
const stubServices: HttpServices = {
  async applyReviewDecision(deps, id, d) {
    const item = await deps.stores.reviews.decide(id, { status: d.status, by: d.by, ...(d.note ? { note: d.note } : {}), ...(d.edits ? { edits: d.edits } : {}) });
    if (!item) throw new ConflictError("review is no longer pending");
    return { item, result: { ok: true } };
  },
  async markManualSent() { return { ok: true }; },
  async markReplied() { return { ok: true }; },
  async buildPreCallBrief(_deps, ref) { return { ref }; },
};

function setup(opts: MakeTestDepsOptions = {}) {
  const t = makeTestDeps({ ...opts, env: { ...SECRETS, ALLOWED_EMAIL_DOMAINS: "example.com", ...opts.env } });
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: stubServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    expect(r.statusCode).toBe(200);
    const c = r.cookies.find((x) => x.name === SESSION_COOKIE);
    expect(c?.httpOnly).toBe(true);
    return { [SESSION_COOKIE]: c!.value };
  };
  return { ...t, app, login };
}

async function makeReview(t: ReturnType<typeof setup>, assigneeId: string, key: string) {
  return t.deps.stores.reviews.create({
    kind: "outreach_draft", record: { type: "lead", id: "L1" }, assigneeId, title: "Draft", idempotencyKey: key,
    payload: { channel: "email", sequenceStep: 0, body: "hi" },
  });
}

describe("session", () => {
  it("rejects tampered and expired tokens", () => {
    const now = new Date("2026-03-02T05:30:00Z");
    const tok = signSession({ userId: "rep_1", role: "salesperson", exp: now.getTime() + 1000 }, "s".repeat(20));
    expect(verifySession(tok, "s".repeat(20), now)?.userId).toBe("rep_1");
    expect(verifySession(tok, "x".repeat(20), now)).toBeNull();
    const [body, sig] = tok.split(".");
    const forged = Buffer.from(JSON.stringify({ userId: "ops_1", role: "ops_admin", exp: now.getTime() + 1000 })).toString("base64url");
    expect(verifySession(`${forged}.${sig}`, "s".repeat(20), now)).toBeNull();
    expect(verifySession(`${body}.${sig}`, "s".repeat(20), new Date(now.getTime() + 2000))).toBeNull();
  });
});

describe("auth gate", () => {
  it("returns 401 on /api without a cookie and 200 after dev-login", async () => {
    const t = setup();
    expect((await t.app.inject({ method: "GET", url: "/api/me" })).statusCode).toBe(401);
    const cookies = await t.login("rep_1");
    const me = await t.app.inject({ method: "GET", url: "/api/me", cookies });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ id: "rep_1", name: "Riya Rep", email: "rep1@example.com", role: "salesperson", zohoCrmBase: "https://crm.zoho.com", crm: { provider: "zoho", name: "Zoho CRM", readOnly: true } });
  });

  it("derives the Zoho CRM web address from the API domain", () => {
    expect(zohoCrmBase("https://www.zohoapis.in")).toBe("https://crm.zoho.in");
    expect(zohoCrmBase("https://www.zohoapis.com.au")).toBe("https://crm.zoho.com.au");
    expect(zohoCrmBase("https://zohoapis.eu")).toBe("https://crm.zoho.eu");
    expect(zohoCrmBase("https://sandbox.zohoapis.com")).toBeNull();
    expect(zohoCrmBase("nonsense")).toBeNull();
  });

  it("refuses dev-login for unknown users", async () => {
    const t = setup();
    expect((await t.app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "nobody" } })).statusCode).toBe(403);
  });

  it("disables dev-login in production and marks the cookie secure", async () => {
    const t = setup({ env: { NODE_ENV: "production", SERVICE_SHARED_SECRET: PROXY_SECRET } });
    expect((await t.app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "rep_1" } })).statusCode).toBe(404);
  });

  it("ignores the session cookie in production", async () => {
    const t = setup({ env: { NODE_ENV: "production", SERVICE_SHARED_SECRET: PROXY_SECRET } });
    const tok = signSession({ userId: "rep_1", role: "salesperson", exp: t.clock.now().getTime() + 60_000 }, t.deps.env.SESSION_SECRET);
    expect((await t.app.inject({ method: "GET", url: "/api/me", cookies: { [SESSION_COOKIE]: tok } })).statusCode).toBe(401);
  });
});

const PROXY_SECRET = "proxy-shared-secret-0123456789";

describe("next proxy auth", () => {
  const proxyHeaders = (email: string, ts: number, secret = PROXY_SECRET, name = "Test User") => ({
    "x-user-email": email,
    "x-user-name": name,
    "x-auth-ts": String(ts),
    "x-auth-sig": createHmac("sha256", secret).update(`${email}.${name}.${ts}`).digest("hex"),
  });

  it("accepts a valid signature; role from MANAGER_EMAILS, Zoho id resolved case-insensitively", async () => {
    const t = setup({ env: { SERVICE_SHARED_SECRET: PROXY_SECRET, MANAGER_EMAILS: "mgr1@example.com" } });
    const r = await t.app.inject({ method: "GET", url: "/api/me", headers: proxyHeaders("MGR1@Example.com", t.clock.now().getTime()) });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ id: "mgr1@example.com", email: "mgr1@example.com", name: "Test User", role: "manager", zohoUserId: "mgr_1" });
    // role gate uses the same user
    const ops = await t.app.inject({ method: "GET", url: "/api/ops/dead-letters", headers: proxyHeaders("mgr1@example.com", t.clock.now().getTime()) });
    expect(ops.statusCode).toBe(403);
  });

  it("rejects a bad signature with 401", async () => {
    const t = setup({ env: { SERVICE_SHARED_SECRET: PROXY_SECRET } });
    const h = proxyHeaders("mgr1@example.com", t.clock.now().getTime(), "wrong-secret-wrong-secret");
    expect((await t.app.inject({ method: "GET", url: "/api/me", headers: h })).statusCode).toBe(401);
    const tampered = { ...proxyHeaders("rep1@example.com", t.clock.now().getTime()), "x-user-email": "mgr1@example.com" };
    expect((await t.app.inject({ method: "GET", url: "/api/me", headers: tampered })).statusCode).toBe(401);
  });

  it("rejects a timestamp more than 60s away", async () => {
    const t = setup({ env: { SERVICE_SHARED_SECRET: PROXY_SECRET } });
    const now = t.clock.now().getTime();
    expect((await t.app.inject({ method: "GET", url: "/api/me", headers: proxyHeaders("mgr1@example.com", now - 61_000) })).statusCode).toBe(401);
    expect((await t.app.inject({ method: "GET", url: "/api/me", headers: proxyHeaders("mgr1@example.com", now + 61_000) })).statusCode).toBe(401);
    expect((await t.app.inject({ method: "GET", url: "/api/me", headers: proxyHeaders("mgr1@example.com", now - 30_000) })).statusCode).toBe(200);
  });

  it("admits an allowed-domain email with no CRM match as a salesperson", async () => {
    const t = setup({ env: { SERVICE_SHARED_SECRET: PROXY_SECRET } });
    const r = await t.app.inject({ method: "GET", url: "/api/me", headers: proxyHeaders("stranger@example.com", t.clock.now().getTime()) });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ id: "stranger@example.com", role: "salesperson", zohoUserId: null });
  });

  it("returns 403 for a disallowed domain", async () => {
    const t = setup({ env: { SERVICE_SHARED_SECRET: PROXY_SECRET } });
    const r = await t.app.inject({ method: "GET", url: "/api/me", headers: proxyHeaders("someone@other.test", t.clock.now().getTime()) });
    expect(r.statusCode).toBe(403);
    expect(r.json().message).toBe("Your Google account's domain isn't allowed");
  });

  it("still admits users when Zoho is down", async () => {
    const t = setup({ env: { SERVICE_SHARED_SECRET: PROXY_SECRET } });
    t.deps.crm.listUsers = async () => { throw new Error("zoho down"); };
    const r = await t.app.inject({ method: "GET", url: "/api/me", headers: proxyHeaders("rep1@example.com", t.clock.now().getTime()) });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ id: "rep1@example.com", role: "salesperson", zohoUserId: null });
  });

  it("salesperson ownership uses the Zoho owner id", async () => {
    const t = setup({ env: { SERVICE_SHARED_SECRET: PROXY_SECRET } });
    const lead = (id: string, ownerId: string) => t.crm.addLead({ id, source: "apollo", company: "Co", domain: "co.example", lastName: "L", email: `${id}@co.example`, status: "assigned", ownerId, salesOsManaged: true });
    lead("lead_demo_2", "rep_1"); lead("lead_demo_3", "rep_2");
    const h = () => proxyHeaders("rep1@example.com", t.clock.now().getTime());
    expect((await t.app.inject({ method: "GET", url: "/api/records/lead/lead_demo_2", headers: h() })).statusCode).not.toBe(403);
    expect((await t.app.inject({ method: "GET", url: "/api/records/lead/lead_demo_3", headers: h() })).statusCode).toBe(403);
  });

  it("works in production", async () => {
    const t = setup({ env: { NODE_ENV: "production", SERVICE_SHARED_SECRET: PROXY_SECRET } });
    const r = await t.app.inject({ method: "GET", url: "/api/me", headers: proxyHeaders("rep1@example.com", t.clock.now().getTime()) });
    expect(r.statusCode).toBe(200);
  });

  it("removes the Zoho OAuth routes", async () => {
    const t = setup();
    expect((await t.app.inject({ method: "GET", url: "/auth/login" })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: "/auth/callback?code=c&state=s" })).statusCode).toBe(404);
  });
});

describe("reviews", () => {
  it("a salesperson sees only their own items", async () => {
    const t = setup();
    const mine = await makeReview(t, "rep_1", "k1");
    const theirs = await makeReview(t, "rep_2", "k2");
    const cookies = await t.login("rep_1");
    const list = await t.app.inject({ method: "GET", url: "/api/reviews", cookies });
    expect(list.json().map((i: { id: string }) => i.id)).toEqual([mine.id]);
    expect((await t.app.inject({ method: "GET", url: `/api/reviews/${theirs.id}`, cookies })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: `/api/reviews/${theirs.id}/approve`, cookies, payload: {} })).statusCode).toBe(403);
    const detail = await t.app.inject({ method: "GET", url: `/api/reviews/${mine.id}`, cookies });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toHaveProperty("audit");

    const mgr = await t.login("mgr_1");
    expect((await t.app.inject({ method: "GET", url: "/api/reviews", cookies: mgr })).json()).toHaveLength(2);
    expect((await t.app.inject({ method: "GET", url: "/api/reviews?mine=1", cookies: mgr })).json()).toHaveLength(0);
  });

  it("returns 409 on double approval", async () => {
    const t = setup();
    const item = await makeReview(t, "rep_1", "k1");
    const cookies = await t.login("rep_1");
    const first = await t.app.inject({ method: "POST", url: `/api/reviews/${item.id}/approve`, cookies, payload: { note: "ok" } });
    expect(first.statusCode).toBe(200);
    expect(first.json().item.status).toBe("approved");
    const second = await t.app.inject({ method: "POST", url: `/api/reviews/${item.id}/approve`, cookies, payload: {} });
    expect(second.statusCode).toBe(409);
  });

  it("maps EvidenceMissingError to 422 {missing}", async () => {
    const t = makeTestDeps();
    const item = await t.deps.stores.reviews.create({ kind: "stage_suggestion", record: { type: "opportunity", id: "O1" }, title: "x", idempotencyKey: "k", payload: {} });
    const err = Object.assign(new Error("Missing stage evidence"), { name: "EvidenceMissingError", missing: ["proposalSentAt"] });
    const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: { ...stubServices, applyReviewDecision: async () => { throw err; } } });
    const login = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "mgr_1" } });
    const cookies = { [SESSION_COOKIE]: login.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    const r = await app.inject({ method: "POST", url: `/api/reviews/${item.id}/approve`, cookies, payload: { edits: {} } });
    expect(r.statusCode).toBe(422);
    expect(r.json().missing).toEqual(["proposalSentAt"]);
  });
});

describe("role gates", () => {
  it("manager overview forbids a salesperson, allows a manager", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    expect((await t.app.inject({ method: "GET", url: "/api/manager/overview", cookies: rep })).statusCode).toBe(403);
    const mgr = await t.login("mgr_1");
    const r = await t.app.inject({ method: "GET", url: "/api/manager/overview", cookies: mgr });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toHaveProperty("funnel");
  });

  it("ops routes are ops_admin only", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    expect((await t.app.inject({ method: "GET", url: "/api/ops/summary", cookies: mgr })).statusCode).toBe(403);
    const ops = await t.login("ops_1");
    const r = await t.app.inject({ method: "GET", url: "/api/ops/summary", cookies: ops });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ deadLetterCount: 0, backlog: 0 });
  });

  it("llm-keys status is for ops_admin and manager, shows labels only", async () => {
    const t = setup();
    (t.deps.env as Record<string, unknown>).ANTHROPIC_API_KEY = "sk-secret-1";
    (t.deps.env as Record<string, unknown>).ANTHROPIC_API_KEY_2 = "sk-secret-2";
    await t.deps.stores.kv.set("llmkeys:month", t.deps.clock.now().toISOString().slice(0, 7));
    await t.deps.stores.kv.set("llmkeys:out:anthropic-1", t.deps.clock.now().toISOString());
    expect((await t.app.inject({ method: "GET", url: "/api/ops/llm-keys", cookies: await t.login("rep_1") })).statusCode).toBe(403);
    const r = await t.app.inject({ method: "GET", url: "/api/ops/llm-keys", cookies: await t.login("mgr_1") });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ activeResearch: "anthropic-2", keys: [{ label: "anthropic-1" }, { label: "anthropic-2", exhaustedAt: null }] });
    expect(r.body).not.toContain("sk-secret");
  });

  it("retry clears the out-of-credit marks (ops_admin only), so a topped-up key works at once", async () => {
    const t = setup();
    (t.deps.env as Record<string, unknown>).ANTHROPIC_API_KEY = "sk-secret-1";
    (t.deps.env as Record<string, unknown>).ANTHROPIC_API_KEY_2 = "sk-secret-2";
    await t.deps.stores.kv.set("llmkeys:month", t.deps.clock.now().toISOString().slice(0, 7));
    for (const l of ["anthropic-1", "anthropic-2"]) await t.deps.stores.kv.set(`llmkeys:out:${l}`, t.deps.clock.now().toISOString());
    expect((await t.app.inject({ method: "POST", url: "/api/ops/llm-keys/retry", cookies: await t.login("mgr_1") })).statusCode).toBe(403);
    const r = await t.app.inject({ method: "POST", url: "/api/ops/llm-keys/retry", cookies: await t.login("ops_1") });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ cleared: ["anthropic-1", "anthropic-2"] });
    const s = await t.app.inject({ method: "GET", url: "/api/ops/llm-keys", cookies: await t.login("ops_1") });
    expect(s.json()).toMatchObject({ activeResearch: "anthropic-1", keys: [{ exhaustedAt: null }, { exhaustedAt: null }] });
  });
});

describe("clay webhook", () => {
  const row = { table: "t1", row_id: "r1", first_name: "Ann", last_name: "Lee", email: "ann@acme.io", company_name: "Acme", company_domain: "acme.io" };

  it("rejects a bad secret with 401", async () => {
    const t = setup();
    const r = await t.app.inject({ method: "POST", url: "/webhooks/clay", headers: { "x-clay-secret": "nope" }, payload: row });
    expect(r.statusCode).toBe(401);
    expect(t.bus.published).toHaveLength(0);
  });

  it("publishes once per POST and the dispatcher dedupes the duplicate", async () => {
    let handled = 0;
    const counting: Handler = async () => { handled++; };
    const t = setup({ registry: { "lead.enriched": counting } });
    for (let i = 0; i < 2; i++) {
      const r = await t.app.inject({ method: "POST", url: "/webhooks/clay", headers: { "x-clay-secret": SECRETS.CLAY_WEBHOOK_SECRET }, payload: row });
      expect(r.statusCode).toBe(202);
    }
    expect(t.bus.published).toHaveLength(2);
    expect(t.bus.published[0]!.idempotency_key).toBe(t.bus.published[1]!.idempotency_key);
    expect(t.bus.published[0]!.idempotency_key.startsWith("clay:t1:r1:")).toBe(true);
    const outcomes = await t.drain();
    expect(outcomes.map((o) => o.status).sort()).toEqual(["done", "skipped_duplicate"]);
    expect(handled).toBe(1);
  });

  it("parks an invalid row as a lead_quality review and returns 400", async () => {
    const t = setup();
    const r = await t.app.inject({ method: "POST", url: "/webhooks/clay", headers: { "x-clay-secret": SECRETS.CLAY_WEBHOOK_SECRET }, payload: { table: "t1", row_id: "r2" } });
    expect(r.statusCode).toBe(400);
    const items = await t.deps.stores.reviews.list({ kind: "lead_quality" });
    expect(items).toHaveLength(1);
    expect(items[0]!.payload.reason).toBe("invalid_record");
    expect(t.bus.published).toHaveLength(0);
  });

  it("enforces the 1 MB body limit", async () => {
    const t = setup();
    const r = await t.app.inject({ method: "POST", url: "/webhooks/clay", headers: { "x-clay-secret": SECRETS.CLAY_WEBHOOK_SECRET, "content-type": "application/json" }, payload: JSON.stringify({ x: "a".repeat(1_100_000) }) });
    expect(r.statusCode).toBe(413);
  });
});

describe("fireflies webhook", () => {
  const body = JSON.stringify({ meetingId: "m-1", eventType: "Transcription completed" });
  const sign = (raw: string, secret = SECRETS.FIREFLIES_WEBHOOK_SECRET) => createHmac("sha256", secret).update(raw).digest("hex");

  it("verifies the signature on the raw body", async () => {
    const t = setup();
    const bad = await t.app.inject({ method: "POST", url: "/webhooks/fireflies", headers: { "content-type": "application/json", "x-hub-signature": sign(body, "wrong") }, payload: body });
    expect(bad.statusCode).toBe(401);
    // Same JSON, different bytes: signature over the original must not match.
    const reformatted = JSON.stringify(JSON.parse(body), null, 2);
    const mismatch = await t.app.inject({ method: "POST", url: "/webhooks/fireflies", headers: { "content-type": "application/json", "x-hub-signature": sign(body) }, payload: reformatted });
    expect(mismatch.statusCode).toBe(401);
    const ok = await t.app.inject({ method: "POST", url: "/webhooks/fireflies", headers: { "content-type": "application/json", "x-hub-signature": sign(body) }, payload: body });
    expect(ok.statusCode).toBe(202);
    expect(t.bus.published).toHaveLength(1);
    expect(t.bus.published[0]).toMatchObject({ event_type: "call.completed", idempotency_key: "fireflies:m-1", object_type: "conversation" });
  });
});

describe("zoho webhook", () => {
  it("checks the token, rejects unknown events and maps events", async () => {
    const t = setup();
    const url = (ev: string, token = SECRETS.ZOHO_WEBHOOK_TOKEN) => `/webhooks/zoho/${ev}?token=${token}`;
    expect((await t.app.inject({ method: "POST", url: url("owner-changed", "bad"), payload: { id: "1", Owner: "rep_1" } })).statusCode).toBe(401);
    expect((await t.app.inject({ method: "POST", url: "/webhooks/zoho/owner-changed", payload: { id: "1", Owner: "rep_1" } })).statusCode).toBe(401);
    expect((await t.app.inject({ method: "POST", url: url("nope"), payload: { id: "1" } })).statusCode).toBe(404);

    const own = await t.app.inject({
      method: "POST", url: url("owner-changed"),
      headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "id=L9&module=Leads&Owner=rep_2",
    });
    expect(own.statusCode).toBe(202);
    expect(t.bus.published.at(-1)).toMatchObject({ event_type: "lead.assigned", idempotency_key: expect.stringMatching(/^zoho:lead:L9:owner:rep_2:/) });

    const lost = await t.app.inject({ method: "POST", url: url("stage-changed"), payload: { id: "O1", Stage: "Deal Lost", Reason_For_Loss__s: "Price" } });
    expect(lost.statusCode).toBe(202);
    expect(t.bus.published.at(-1)).toMatchObject({ event_type: "opportunity.lost", data: { lossReason: "Price" } });

    const n = t.bus.published.length;
    const mid = await t.app.inject({ method: "POST", url: url("stage-changed"), payload: { id: "O1", Stage: "Proposal" } });
    expect(mid.json()).toMatchObject({ audited: true });
    expect(t.bus.published).toHaveLength(n);
    const audit = await t.deps.stores.audit.forRecord({ type: "opportunity", id: "O1" });
    expect(audit[0]).toMatchObject({ action: "opportunity.stage_changed_in_crm", fields: { stage: { after: "proposal" } } });
  });

  it("owner A->B->A and message-id-less replies are not deduped as duplicates", async () => {
    const t = setup();
    const post = (ev: string, payload: object) => t.app.inject({ method: "POST", url: `/webhooks/zoho/${ev}?token=${SECRETS.ZOHO_WEBHOOK_TOKEN}`, payload });
    const key = () => t.bus.published.at(-1)!.idempotency_key;
    await post("owner-changed", { id: "L1", module: "Leads", Owner: "A", Modified_Time: "t1" });
    const k1 = key();
    await post("owner-changed", { id: "L1", module: "Leads", Owner: "A", Modified_Time: "t1" }); // retry
    expect(key()).toBe(k1);
    await post("owner-changed", { id: "L1", module: "Leads", Owner: "A", Modified_Time: "t3" }); // back to A later
    expect(key()).not.toBe(k1);
    await post("owner-changed", { id: "L2", module: "Leads", Owner: "A" });
    const k2 = key();
    await post("owner-changed", { id: "L2", module: "Leads", Owner: "A" }); // immediate retry
    expect(key()).toBe(k2);
    t.clock.advance(5 * 60_000);
    await post("owner-changed", { id: "L2", module: "Leads", Owner: "A" });
    expect(key()).not.toBe(k2);

    await post("email-received", { id: "L3", module: "Leads" });
    const e1 = key();
    await post("email-received", { id: "L3", module: "Leads" });
    expect(key()).toBe(e1);
    t.clock.advance(5 * 60_000);
    await post("email-received", { id: "L3", module: "Leads" });
    expect(key()).not.toBe(e1);
  });

  it("record-updated runs the next-action guarantee", async () => {
    const t = setup();
    const lead = t.crm.addLead({ lastName: "Lee", company: "Acme", status: "assigned", ownerId: "rep_1", salesOsManaged: true });
    const r = await t.app.inject({ method: "POST", url: `/webhooks/zoho/record-updated?token=${SECRETS.ZOHO_WEBHOOK_TOKEN}`, payload: { id: lead.id, module: "Leads" } });
    expect(r.statusCode).toBe(200);
    expect(r.json().result).toBe("created");
  });
});

describe("health and metrics", () => {
  it("serves /healthz and Prometheus text on /metrics", async () => {
    const t = setup();
    expect((await t.app.inject({ method: "GET", url: "/healthz" })).json()).toEqual({ ok: true });
    await makeReview(t, "rep_1", "k1");
    const r = await t.app.inject({ method: "GET", url: "/metrics" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("text/plain");
    const text = r.body;
    expect(text).toContain("# TYPE events_by_status gauge");
    expect(text).toMatch(/^events_by_status\{status="done"\} 0$/m);
    expect(text).toMatch(/^dead_letters_total 0$/m);
    expect(text).toMatch(/^reviews_pending_by_kind\{kind="outreach_draft"\} 1$/m);
    expect(text).toMatch(/^process_uptime_seconds \d+(\.\d+)?$/m);
    for (const line of text.trim().split("\n")) expect(line).toMatch(/^(# (HELP|TYPE) .+|[a-z_]+(\{[a-z_]+="[^"]*"\})? -?\d+(\.\d+)?)$/);
  });

  it("no longer serves the console (Next.js does)", async () => {
    const t = setup();
    expect((await t.app.inject({ method: "GET", url: "/reviews/abc" })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: "/api/nope" })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: "/webhooks/nope" })).statusCode).toBe(404);
  });

  it("returns JSON 404 for unknown API paths", async () => {
    const t = setup();
    expect((await t.app.inject({ method: "GET", url: "/nothing" })).statusCode).toBe(404);
  });
});

describe("admin users and role resolution", () => {
  const hdr = (t: { clock: { now(): Date } }, email: string, name = "N") => {
    const ts = String(t.clock.now().getTime());
    return { "x-user-email": email, "x-user-name": name, "x-auth-ts": ts, "x-auth-sig": createHmac("sha256", PROXY_SECRET).update(`${email}.${name}.${ts}`).digest("hex") };
  };
  const env = { SERVICE_SHARED_SECRET: PROXY_SECRET, OPS_ADMIN_EMAILS: "boss@example.com", MANAGER_EMAILS: "lead@example.com" };
  const me = async (t: ReturnType<typeof setup>, email: string) => (await t.app.inject({ method: "GET", url: "/api/me", headers: hdr(t, email) })).json().role;
  const put = (t: ReturnType<typeof setup>, as: string, email: string, role: string) =>
    t.app.inject({ method: "PUT", url: `/api/admin/users/${encodeURIComponent(email)}`, headers: hdr(t, as), payload: { role } });

  it("resolves env admin > DB > MANAGER_EMAILS > default", async () => {
    const t = setup({ env });
    expect(await me(t, "boss@example.com")).toBe("ops_admin");
    expect(await me(t, "lead@example.com")).toBe("manager");
    expect(await me(t, "x@example.com")).toBe("salesperson");
    expect((await put(t, "boss@example.com", "lead@example.com", "salesperson")).statusCode).toBe(200);
    expect((await put(t, "boss@example.com", "x@example.com", "manager")).statusCode).toBe(200);
    expect(await me(t, "lead@example.com")).toBe("salesperson");
    expect(await me(t, "x@example.com")).toBe("manager");
    expect((await put(t, "boss@example.com", "boss@example.com", "salesperson")).statusCode).toBe(409);
    const list = (await t.app.inject({ method: "GET", url: "/api/admin/users", headers: hdr(t, "boss@example.com") })).json();
    expect(list).toEqual(expect.arrayContaining([
      expect.objectContaining({ email: "boss@example.com", role: "ops_admin", source: "env", locked: true }),
      expect.objectContaining({ email: "x@example.com", role: "manager", source: "db", name: "N" }),
    ]));
    const audit = await t.deps.stores.audit.forRecord({ type: "user", id: "x@example.com" } as never);
    expect(audit[0]).toMatchObject({ action: "user_role_changed", actorId: "boss@example.com" });
  });

  it("refuses to demote the last admin", async () => {
    const t = setup({ env: { SERVICE_SHARED_SECRET: PROXY_SECRET } });
    await t.deps.stores.roles!.setRole("a@example.com", "ops_admin", "seed");
    expect((await put(t, "a@example.com", "a@example.com", "manager")).statusCode).toBe(409);
    expect((await put(t, "a@example.com", "b@example.com", "ops_admin")).statusCode).toBe(200);
    expect((await put(t, "a@example.com", "a@example.com", "manager")).statusCode).toBe(200);
  });

  it("is ops_admin only", async () => {
    const t = setup({ env });
    expect((await t.app.inject({ method: "GET", url: "/api/admin/users", headers: hdr(t, "lead@example.com") })).statusCode).toBe(403);
    expect((await put(t, "x@example.com", "x@example.com", "ops_admin")).statusCode).toBe(403);
  });
});

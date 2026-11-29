import { describe, expect, it } from "vitest";
import { callWhen } from "../../src/handlers/call-completed.js";
import { mapFirefliesTranscript } from "../../src/adapters/fireflies/client.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import type { ListedLead } from "../../src/ports/index.js";
import { meeting, publish, seedLead, setup } from "./deals/fixtures.js";

const call = (ref: string, over: Record<string, unknown> = {}) => ({ ...meeting(ref, []), title: `uic-${ref}`, ...over });

describe("unlinked calls", () => {
  it("makes no review for a call with no attendee email, no phone match and no candidates", async () => {
    const t = setup();
    t.fireflies.addMeeting(call("ff_a"));
    const out = await publish(t, "call.completed", { type: "conversation", id: "ff_a" }, "call:ff_a", { providerRef: "ff_a" });
    expect(out.map((o) => o.status)).toEqual(["done"]);
    expect(await t.deps.stores.reviews.list({})).toHaveLength(0);
  });

  it("matches a phone call to an open lead by phone digits (format ignored)", async () => {
    const t = setup();
    const lead = seedLead(t, { phone: "+91 98765-43210", email: "x@y.example" });
    await t.deps.stores.leadMirror!.upsertMany([lead as unknown as ListedLead], new Date().toISOString());
    t.fireflies.addMeeting(call("ff_b", { attendeePhones: ["09876543210"] }));
    await publish(t, "call.completed", { type: "conversation", id: "ff_b" }, "call:ff_b", { providerRef: "ff_b" });
    expect(await t.deps.stores.reviews.list({ kind: "lead_quality" })).toHaveLength(0);
    const [item] = await t.deps.stores.reviews.list({ kind: "discovery_facts" });
    expect(item!.record).toEqual({ type: "lead", id: lead.id });
  });

  it("still queues an unmatched call that has an outside email; title has time and length; deduped on providerRef", async () => {
    const t = setup();
    t.fireflies.addMeeting({ ...meeting("ff_c", ["stranger@nowhere.example"]), durationSeconds: 754 });
    await publish(t, "call.completed", { type: "conversation", id: "ff_c" }, "call:ff_c", { providerRef: "ff_c" });
    await publish(t, "call.completed", { type: "conversation", id: "ff_c" }, "call:ff_c2", { providerRef: "ff_c" });
    const lq = await t.deps.stores.reviews.list({ kind: "lead_quality" });
    expect(lq).toHaveLength(1);
    expect(lq[0]!.title).toBe("Unlinked call: 1 Mar, 2:30 pm, 13 min");
  });

  it("callWhen handles a missing time and length", () => {
    expect(callWhen("Asia/Kolkata", "1970-01-01T00:00:00.000Z")).toBe("time unknown");
    expect(callWhen("Asia/Kolkata", "2026-03-01T09:00:00.000Z", 40)).toBe("1 Mar, 2:30 pm, 1 min");
  });

  it("Fireflies mapping reads attendee phones, emails and call length (minutes)", () => {
    const m = mapFirefliesTranscript({
      id: "x", title: "t", date: 1, duration: 2.5, participants: [],
      meeting_attendees: [{ email: "A@B.com", phoneNumber: "+91 98765 43210" }, { email: null, phoneNumber: "123" }],
    });
    expect(m.attendeePhones).toEqual(["+91 98765 43210"]);
    expect(m.attendeeEmails).toEqual(["a@b.com"]);
    expect(m.durationSeconds).toBe(150);
  });
});

describe("review count + dismiss all unlinked", () => {
  async function app() {
    const t = setup();
    const a = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
    const login = async (userId: string) => {
      const r = await a.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
      return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    };
    const mk = (key: string, over: Record<string, unknown> = {}) => t.deps.stores.reviews.create({
      kind: "lead_quality", record: { type: "conversation", id: key }, assigneeId: "mgr_1", title: "Unlinked call: x",
      payload: { reason: "ambiguous_match", candidates: [] }, idempotencyKey: key, ...over,
    } as never);
    return { t, a, login, mk };
  }

  it("counts past 500 and dismisses only candidate-less unlinked items, managers only", async () => {
    const { t, a, login, mk } = await app();
    for (let i = 0; i < 520; i++) await mk(`u${i}`);
    await mk("withc", { payload: { reason: "existing_customer_contact", candidates: [{ type: "contact", id: "c1" }] } });
    await t.deps.stores.reviews.create({ kind: "outreach_draft", record: { type: "lead", id: "L1" }, assigneeId: "rep_1", title: "Draft", idempotencyKey: "d1", payload: {} });
    const mgr = await login("mgr_1");
    const c = (await a.inject({ method: "GET", url: "/api/reviews/count", cookies: mgr })).json();
    expect(c.count).toBe(522);
    expect(c.byKind.lead_quality).toBe(521);
    expect(c.mine).toBeLessThan(c.count);
    const rep = await login("rep_1");
    expect((await a.inject({ method: "GET", url: "/api/reviews/count", cookies: rep })).json().count).toBe(1);
    expect((await a.inject({ method: "POST", url: "/api/reviews/dismiss-unlinked", cookies: rep })).statusCode).toBe(403);
    const r = await a.inject({ method: "POST", url: "/api/reviews/dismiss-unlinked", cookies: mgr });
    expect(r.json()).toEqual({ dismissed: 520 });
    expect((await a.inject({ method: "GET", url: "/api/reviews/count", cookies: mgr })).json().count).toBe(2);
    expect(await t.deps.stores.reviews.list({ status: "rejected", limit: 1000 })).toHaveLength(520);
  });
});

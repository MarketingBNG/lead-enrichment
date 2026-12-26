/** Leads whose booked call is due or missed: in Needs action (semi-qualified ones too), same number on the tab; out until their day. */
import { expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import type { HttpServices } from "../../src/http/types.js";

const H = 3_600_000;
it("lists, counts and shows booked calls", async () => {
  const t = setupEnrichment({}); const store = t.deps.stores.leadMirror!;
  const now = t.deps.clock.now().getTime(), iso = (d: number) => new Date(now + d).toISOString();
  const { leadMirrorSync } = await import("../../src/services/lead-mirror.js"); await leadMirrorSync(t.deps);
  let n = 0;
  const lead = (id: string, rawStatus: string, booked: Array<[number, number]>, last: number | null = -20 * 24 * H, extra: object = {}) => ({
    id, lastName: id, company: id, ownerId: "rep_1", rawStatus, legacyStatus: rawStatus, phone: `98765000${10 + n++}`, source: "legacy", status: "contacted", converted: false, consent: { emailOptOut: false, whatsappConsent: false },
    createdAt: iso(-40 * 24 * H), modifiedAt: iso(-20 * 24 * H), followUpAt: null,
    zohoCalls: { count: last === null ? 0 : 1, first: last === null ? null : iso(last), last: last === null ? null : iso(last), changedAt: iso(-20 * 24 * H), booked: booked.map(([at, made]) => ({ at: iso(at), madeAt: iso(made) })) }, ...extra });
  const D = 24 * H;
  await store.upsertMany([
    lead("MISSED", "Follow-up", [[-2 * D, -10 * D]]), lead("SEMI", "Semi-Qualified Lead", [[-0.5 * H, -10 * D]]), lead("LATER", "Follow-up", [[5 * D, -10 * D]], undefined, { followUpAt: "2020-01-01" }),
    lead("PLAIN", "Follow-up", []), lead("SEMIPLAIN", "Semi-Qualified Lead", []), lead("DEAD", "Dead Lead", [[-2 * D, -10 * D]]),
  ] as never, t.deps.clock.now().toISOString());
  t.crm.addLead({ id: "MISSED", lastName: "MISSED", company: "MISSED", ownerId: "rep_1" });
  t.crm.callTimesForLeads = async (ids) => Object.fromEntries(ids.filter((i) => i !== "DEAD").map((i) => [i, [iso(-20 * D)]]));
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "ops_1" } }); const cookies = { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  const get = async (url: string) => { const x = await app.inject({ method: "GET", url: `/api${url}`, cookies }); expect(x.statusCode, x.body).toBe(200); return x.json(); };
  const list = (await get("/leads?gate=action")).items as Array<{ id: string; action: { kind: string }; bookedCall: { state: string } | null; followUp: { due: boolean } }>;
  expect(list[0]!.id).toBe("SEMI"); // booked for today: first
  expect(Object.fromEntries(list.map((l) => [l.id, [l.action.kind, l.bookedCall?.state ?? null, l.followUp.due]]))).toEqual({ SEMI: ["booked_call", "due", true], MISSED: ["booked_call", "missed", true], PLAIN: ["followup", null, true] });
  expect((await get("/leads?counts=1")).counts.action).toBe(3); // the tab says what the list shows
  const every = Object.fromEntries(((await get("/leads?limit=50")).items as typeof list).map((l) => [l.id, l.bookedCall?.state ?? null]));
  expect(every).toMatchObject({ LATER: "later", MISSED: "missed", SEMI: "due", DEAD: null, PLAIN: null });
  expect((await get("/leads/MISSED")).lead.bookedCall).toMatchObject({ state: "missed" });
  // A call made since: off the list, though the copy of Zoho has not caught up yet.
  t.crm.callTimesForLeads = async (ids) => Object.fromEntries(ids.map((i) => [i, [iso(-20 * D), iso(-1000)]]));
  expect((await get("/leads/MISSED")).lead.bookedCall).toBeNull();
});

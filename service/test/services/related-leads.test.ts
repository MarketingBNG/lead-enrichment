/** "Seen before" banner data: the same person or company among ALL leads, converted and closed ones included. */
import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { findRelatedLeads } from "../../src/services/related-leads.js";

const lead = (o: Record<string, unknown>) => ({ lastName: "X", company: "Acme", createdAt: "2026-11-01T00:00:00.000Z", ...o });

async function setup(leads: Array<Record<string, unknown>>) {
  const t = setupEnrichment({});
  const added = leads.map((l) => t.crm.addLead(lead(l) as never));
  // The live read drops fields only the copy holds (converted Deal snapshot), so the copy gets the full rows.
  await t.deps.stores.leadMirror!.upsertMany(added.map((a, i) => ({ ...a, ...lead(leads[i]!) })) as never, "2026-12-01T00:00:00.000Z");
  return t;
}
const names = new Map([["rep_1", "Riya Rep"], ["rep_2", "Sam Rep"]]);

describe("findRelatedLeads", () => {
  it("finds a past client by the same email, with the deal and who handled it", async () => {
    const t = await setup([
      { id: "NEW", firstName: "Asha", lastName: "Rao", email: "Asha@Acme.com", phone: "+1 212 555 0100" },
      { id: "OLD", firstName: "Asha", lastName: "Rao", email: "asha@acme.com", ownerId: "rep_1", converted: true, convertedAt: "2026-03-12T10:00:00.000Z",
        deal: { id: "D1", name: "Acme CFO", stage: "Project In Progress", ownerId: "rep_2" } },
    ]);
    const r = await findRelatedLeads(t.deps, { id: "NEW", email: "Asha@Acme.com", phone: "+1 212 555 0100" }, { ownerNames: names });
    expect(r).toEqual([{ leadId: "OLD", name: "Asha Rao", company: "Acme", by: "email", kind: "client", status: null, ownerName: "Sam Rep",
      createdAt: "2026-11-01T00:00:00.000Z", convertedAt: "2026-03-12T10:00:00.000Z", deal: { name: "Acme CFO", stage: "Project In Progress", outcome: "won", lossReason: null } }]);
  });

  it("matches by phone (any format), and never returns the lead itself", async () => {
    const t = await setup([
      { id: "NEW", email: "a@gmail.com", phone: "(212) 555-0100" },
      { id: "P1", email: "other@gmail.com", phone: "+1 212 555 0100", rawStatus: "Follow-up", ownerId: "rep_1" },
    ]);
    const r = await findRelatedLeads(t.deps, { id: "NEW", email: "a@gmail.com", phone: "(212) 555-0100" }, { ownerNames: names });
    expect(r.map((x) => [x.leadId, x.by, x.kind, x.status, x.ownerName])).toEqual([["P1", "phone", "open", "Follow-up", "Riya Rep"]]);
  });

  it("a free-mail address matches the same person, but never the same company", async () => {
    const t = await setup([
      { id: "NEW", email: "someone@gmail.com" },
      { id: "SAME", email: "someone@gmail.com", rawStatus: "Dead Lead" },
      { id: "STRANGER", email: "another@gmail.com", converted: true, deal: { id: "D9", stage: "Deal Complete" } },
    ]);
    const r = await findRelatedLeads(t.deps, { id: "NEW", email: "someone@gmail.com" }, { ownerNames: names });
    expect(r.map((x) => [x.leadId, x.by, x.kind])).toEqual([["SAME", "email", "closed"]]);
  });

  it("same company domain: shown when the company is in a deal or being worked, not for closed leads; exact domain only", async () => {
    const t = await setup([
      { id: "NEW", email: "cfo@acme.com" },
      { id: "WON", email: "ceo@acme.com", converted: true, deal: { id: "D1", name: "Acme", stage: "Deal Complete" } },
      { id: "OPEN", email: "vp@acme.com", rawStatus: "Not Reachable" },
      { id: "DEAD", email: "old@acme.com", rawStatus: "Junk Lead" },
      { id: "OTHER", email: "x@acme.com.au", converted: true, deal: { id: "D2", stage: "Deal Complete" } },
    ]);
    const r = await findRelatedLeads(t.deps, { id: "NEW", email: "cfo@acme.com" }, { ownerNames: names });
    expect(r.map((x) => [x.leadId, x.by, x.kind])).toEqual([["WON", "company", "client"], ["OPEN", "company", "open"]]);
  });

  it("a shared mailbox (info@) is a company match, not a person match", async () => {
    const t = await setup([
      { id: "NEW", email: "info@acme.com" },
      { id: "A", email: "info@acme.com", converted: true, deal: { id: "D1", stage: "Deal Lost", lossReason: "Price" } },
    ]);
    const r = await findRelatedLeads(t.deps, { id: "NEW", email: "info@acme.com" }, { ownerNames: names });
    expect(r).toMatchObject([{ leadId: "A", by: "company", kind: "lost_deal", deal: { outcome: "lost", lossReason: "Price" } }]);
  });

  it("orders client, deal, open, lost deal, closed; person matches before company; at most 5", async () => {
    const t = await setup([
      { id: "NEW", email: "asha@acme.com", phone: "9876543210" },
      { id: "CLOSED", email: "asha@acme.com", rawStatus: "Lead Lost" },
      { id: "LOST", email: "asha@acme.com", converted: true, deal: { id: "D1", stage: "Deal Lost" } },
      { id: "OPENCO", email: "b@acme.com" },
      { id: "OPENME", email: "asha@acme.com" },
      { id: "DEAL", email: "c@acme.com", converted: true, deal: { id: "D2", stage: "Proposal Sent" } },
      { id: "CLIENT", email: "d@acme.com", converted: true, deal: { id: "D3", stage: "Deal Complete" } },
      { id: "NODEAL", email: "e@acme.com", converted: true },
    ]);
    const r = await findRelatedLeads(t.deps, { id: "NEW", email: "asha@acme.com", phone: "9876543210" }, { ownerNames: names });
    expect(r.map((x) => x.leadId)).toEqual(["CLIENT", "DEAL", "NODEAL", "OPENME", "OPENCO"]);
    expect(r.find((x) => x.leadId === "NODEAL")).toMatchObject({ kind: "deal", deal: null });
  });

  it("a number shared by many leads (a switchboard) and a domain on very many leads say nothing", async () => {
    const many = Array.from({ length: 6 }, (_, i) => ({ id: "S" + i, email: "p" + i + "@gmail.com", phone: "+91 98765 43210" }));
    const crowd = Array.from({ length: 16 }, (_, i) => ({ id: "C" + i, email: "u" + i + "@bigco.com", converted: true, deal: { id: "D" + i, stage: "Deal Complete" } }));
    const t = await setup([{ id: "NEW", email: "me@bigco.com", phone: "9876543210" }, ...many, ...crowd]);
    expect(await findRelatedLeads(t.deps, { id: "NEW", email: "me@bigco.com", phone: "9876543210" }, { ownerNames: names })).toEqual([]);
  });

  it("nothing to match on, or no copy of the leads: an empty list, never an error", async () => {
    const t = await setup([{ id: "NEW" }, { id: "B" }]);
    expect(await findRelatedLeads(t.deps, { id: "NEW" }, { ownerNames: names })).toEqual([]);
    expect(await findRelatedLeads(t.deps, { id: "NEW", email: "not-an-email", phone: "123" }, { ownerNames: names })).toEqual([]);
    expect(await findRelatedLeads({ ...t.deps, stores: { ...t.deps.stores, leadMirror: undefined } } as never, { id: "NEW", email: "a@acme.com" }, { ownerNames: names })).toEqual([]);
    const broken = { ...t.deps, stores: { ...t.deps.stores, leadMirror: { query: async () => { throw new Error("db down"); }, byPhoneDigits: async () => { throw new Error("db down"); } } } };
    expect(await findRelatedLeads(broken as never, { id: "NEW", email: "a@acme.com", phone: "9876543210" }, { ownerNames: names })).toEqual([]);
  });
});

describe("GET /api/leads/:id", () => {
  it("returns the related leads for the banner", async () => {
    const t = await setup([
      { id: "NEW", firstName: "Asha", lastName: "Rao", email: "asha@acme.com", ownerId: "rep_1" },
      { id: "OLD", firstName: "Asha", lastName: "Rao", email: "asha@acme.com", ownerId: "rep_1", converted: true, deal: { id: "D1", name: "Acme CFO", stage: "Deal Complete" } },
    ]);
    const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
    const login = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "ops_1" } });
    const cookies = { [SESSION_COOKIE]: login.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    const res = await app.inject({ method: "GET", url: "/api/leads/NEW", cookies });
    expect(res.statusCode).toBe(200);
    expect(res.json().related).toMatchObject([{ leadId: "OLD", by: "email", kind: "client", deal: { name: "Acme CFO", outcome: "won" } }]);
  });
});

describe("review fixes", () => {
  it("placeholder phones and emails never match", async () => {
    const t = await setup([
      { id: "NEW", email: "test@test.com", phone: "9999999999" },
      { id: "A", email: "test@test.com", converted: true, deal: { id: "D1", stage: "Deal Complete" } },
      { id: "B", phone: "+91 99999 99999", converted: true, deal: { id: "D2", stage: "Deal Complete" } },
    ]);
    expect(await findRelatedLeads(t.deps, { id: "NEW", email: "test@test.com", phone: "9999999999" })).toEqual([]);
    expect(await findRelatedLeads(t.deps, { id: "NEW", phone: "1234567890" })).toEqual([]);
  });

  it("an email on many leads (an agency, a shared address) says nothing", async () => {
    const many = Array.from({ length: 4 }, (_, i) => ({ id: "E" + i, email: "ops@agencyco.com", converted: true, deal: { id: "D" + i, stage: "Deal Complete" } }));
    const t = await setup([{ id: "NEW", email: "ops@agencyco.com" }, ...many]);
    const r = await findRelatedLeads(t.deps, { id: "NEW", email: "ops@agencyco.com" });
    expect(r.every((x) => x.by === "company")).toBe(true);
  });

  it("a phone on three other leads is a shared line", async () => {
    const t = await setup([{ id: "NEW", phone: "2125550100" }, ...["P1", "P2", "P3"].map((id) => ({ id, phone: "+1 212 555 0100" }))]);
    expect(await findRelatedLeads(t.deps, { id: "NEW", phone: "2125550100" })).toEqual([]);
  });

  it("a viewer who may not see the other lead gets no name, company, status or deal details", async () => {
    const t = await setup([
      { id: "NEW", email: "asha@acme.com", ownerId: "rep_1" },
      { id: "OLD", firstName: "Asha", lastName: "Rao", email: "asha@acme.com", ownerId: "rep_2", rawStatus: "Lost Lead", converted: true,
        deal: { id: "D1", name: "Acme CFO", stage: "Deal Lost", lossReason: "Price", ownerId: "rep_2" } },
    ]);
    const r = await findRelatedLeads(t.deps, { id: "NEW", email: "asha@acme.com" }, { ownerNames: names, canSee: (l) => l.ownerId === "rep_1" });
    expect(r).toEqual([{ leadId: "OLD", name: null, company: null, by: "email", kind: "lost_deal", status: null, ownerName: "Sam Rep",
      createdAt: "2026-11-01T00:00:00.000Z", convertedAt: null, deal: { name: null, stage: null, outcome: "lost", lossReason: null }, restricted: true }]);
  });
});

import { describe, expect, it } from "vitest";
import { classifyMatch, fillBlanksPatch } from "../../src/core/dedupe.js";
import { chooseOwner } from "../../src/core/routing.js";
import { addBusinessDays, addHours } from "../../src/core/businessTime.js";
import { normalizeEnrichedLead } from "../../src/core/normalize.js";
import type { Contact, Account } from "../../src/schemas/canonical.js";
import { input, lead, routing, sla, user } from "./fixtures.js";

const inp = normalizeEnrichedLead(input());
const contact = (o: Partial<Contact>): Contact => ({ id: "C1", lastName: "Rao", consent: { emailOptOut: false, whatsappConsent: false }, ...o });
const acct: Account = { id: "A9", name: "Acme", domain: "https://www.acme.com" };

describe("classifyMatch", () => {
  it("new without matches, with account by domain", () => {
    expect(classifyMatch(inp, { leads: [], contacts: [], accounts: [] }, new Set())).toEqual({ kind: "new" });
    expect(classifyMatch(inp, { leads: [], contacts: [], accounts: [acct] }, new Set())).toEqual({ kind: "new", accountId: "A9" });
  });
  it("update_managed on one strong managed lead (email)", () => {
    const d = classifyMatch(inp, { leads: [lead({ email: "ASHA@acme.com" })], contacts: [], accounts: [] }, new Set());
    expect(d).toEqual({ kind: "update_managed", leadId: "L1" });
  });
  it("adopt_legacy on one strong unmanaged lead (linkedin)", () => {
    const d = classifyMatch(inp, { leads: [lead({ salesOsManaged: false, ownerId: "o7", linkedinUrl: "http://linkedin.com/in/AshaRao/" })], contacts: [], accounts: [] }, new Set());
    expect(d).toEqual({ kind: "adopt_legacy", leadId: "L1", ownerId: "o7" });
  });
  it("existing_contact wins over leads and reports open opportunities", () => {
    const d = classifyMatch(inp, { leads: [lead({ email: "asha@acme.com" })], contacts: [contact({ email: "asha@acme.com", accountId: "A1" })], accounts: [] }, new Set(["A1"]));
    expect(d).toEqual({ kind: "existing_contact", contactId: "C1", accountId: "A1", hasOpenOpportunity: true });
    const d2 = classifyMatch(inp, { leads: [], contacts: [contact({ email: "asha@acme.com", accountId: "A2" })], accounts: [] }, new Set(["A1"]));
    expect(d2).toMatchObject({ kind: "existing_contact", hasOpenOpportunity: false });
  });
  it("ambiguous on multiple strong lead matches", () => {
    const d = classifyMatch(inp, { leads: [lead({ id: "L1", email: "asha@acme.com" }), lead({ id: "L2", linkedinUrl: "https://www.linkedin.com/in/asharao" })], contacts: [], accounts: [] }, new Set());
    expect(d).toMatchObject({ kind: "ambiguous", candidates: [{ type: "lead", id: "L1" }, { type: "lead", id: "L2" }] });
  });
  it("same lead returned twice is not ambiguous", () => {
    const l = lead({ email: "asha@acme.com" });
    expect(classifyMatch(inp, { leads: [l, l], contacts: [], accounts: [] }, new Set()).kind).toBe("update_managed");
  });
  it("ambiguous on multiple strong contact matches", () => {
    const d = classifyMatch(inp, { leads: [], contacts: [contact({ id: "C1", email: "asha@acme.com" }), contact({ id: "C2", linkedinUrl: "https://www.linkedin.com/in/asharao" })], accounts: [] }, new Set());
    expect(d.kind).toBe("ambiguous");
  });
  it("ambiguous on weak name+domain only", () => {
    const d = classifyMatch(inp, { leads: [lead({ email: "a.rao@acme.com" })], contacts: [], accounts: [acct] }, new Set());
    expect(d).toEqual({ kind: "ambiguous", candidates: [{ type: "lead", id: "L1" }], reason: "weak_name_domain_match" });
  });
});

describe("fillBlanksPatch", () => {
  it("fills only blanks and never touches owner or status", () => {
    const p = fillBlanksPatch(lead({ title: "CFO", phone: "", ownerId: "o1" }), { title: "CEO", phone: "123", industry: "SaaS", ownerId: "o2", status: "contacted", email: "" });
    expect(p).toEqual({ phone: "123", industry: "SaaS" });
  });
});

describe("chooseOwner", () => {
  const users = [user("u1"), user("u2"), user("u3"), user("d1"), user("d2")];
  it("round-robins with wraparound", () => {
    let state = { cursorByPool: {} as Record<string, number> };
    const got: (string | null)[] = [];
    for (let i = 0; i < 4; i++) {
      const r = chooseOwner({ country: "US" }, routing, users, state, {});
      got.push(r.ownerId);
      expect(r.pool).toBe("us");
      state = r.nextState;
    }
    expect(got).toEqual(["u1", "u2", "u3", "u1"]);
  });
  it("skips inactive and at-capacity users", () => {
    const us = [user("u1", { active: false }), user("u2", { capacity: 3 }), user("u3")];
    const r = chooseOwner({ country: "US" }, routing, us, { cursorByPool: {} }, { u2: 3 });
    expect(r.ownerId).toBe("u3");
    expect(r.nextState.cursorByPool.us).toBe(0);
  });
  it("ignores capacity when respectCapacity is false", () => {
    const r = chooseOwner({ country: "US" }, { ...routing, respectCapacity: false }, users, { cursorByPool: {} }, { u1: 99 });
    expect(r.ownerId).toBe("u1");
  });
  it("empty matching pool falls back to default", () => {
    const r = chooseOwner({ country: "IN" }, routing, users, { cursorByPool: {} }, {});
    expect(r).toMatchObject({ ownerId: "d1", pool: "default" });
  });
  it("returns null when no one qualifies and leaves state unchanged", () => {
    const r = chooseOwner({ country: "US" }, routing, [user("u1", { active: false })], { cursorByPool: { us: 1 } }, {});
    expect(r.ownerId).toBeNull();
    expect(r.nextState.cursorByPool.us).toBe(1);
  });
});

describe("businessTime (Asia/Kolkata)", () => {
  // 2026-11-06 is a Friday. 10:00 IST = 04:30Z.
  it("Friday + 1 business day = Monday, same time of day", () => {
    expect(addBusinessDays(new Date("2026-11-06T04:30:00Z"), 1, sla).toISOString()).toBe("2026-11-09T04:30:00.000Z");
  });
  it("Thursday + 3 = Tuesday", () => {
    expect(addBusinessDays(new Date("2026-11-05T04:30:00Z"), 3, sla).toISOString()).toBe("2026-11-10T04:30:00.000Z");
  });
  it("uses the local weekday: Friday 20:00Z is already Saturday in IST", () => {
    // Fri 20:00Z = Sat 01:30 IST; +1 business day -> Mon 01:30 IST = Sun 20:00Z
    expect(addBusinessDays(new Date("2026-11-06T20:00:00Z"), 1, sla).toISOString()).toBe("2026-11-08T20:00:00.000Z");
  });
  it("Saturday + 1 = Monday; 0 days unchanged", () => {
    expect(addBusinessDays(new Date("2026-11-07T06:00:00Z"), 1, sla).toISOString()).toBe("2026-11-09T06:00:00.000Z");
    expect(addBusinessDays(new Date("2026-11-07T06:00:00Z"), 0, sla).toISOString()).toBe("2026-11-07T06:00:00.000Z");
  });
  it("addHours", () => {
    expect(addHours(new Date("2026-11-06T04:30:00Z"), 24).toISOString()).toBe("2026-11-07T04:30:00.000Z");
  });
});

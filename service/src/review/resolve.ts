/**
 * Resolve a CRM record from meeting attendee emails (spec §9 step 2, AC5).
 * Preference: a Contact whose account has an open opportunity (that opportunity), then an
 * unconverted Lead (Sales-OS-managed first). Internal attendees (CRM users) are ignored.
 */
import type { Deps } from "../deps.js";
import type { Contact, Lead, Opportunity, RecordRef } from "../schemas/canonical.js";

export type Resolution =
  | { kind: "opportunity"; ref: RecordRef; opportunity: Opportunity; contact?: Contact }
  | { kind: "lead"; ref: RecordRef; lead: Lead }
  | { kind: "contact_only"; contacts: Contact[] }
  | { kind: "unmatched"; externalEmails: string[] };

const lc = (s: string) => s.trim().toLowerCase();

export async function externalEmails(deps: Pick<Deps, "crm">, emails: string[]): Promise<string[]> {
  const internal = new Set((await deps.crm.listUsers()).map((u) => lc(u.email)));
  return [...new Set(emails.map(lc).filter((e) => e.includes("@") && !internal.has(e)))];
}

export async function opportunityForContact(deps: Pick<Deps, "crm">, c: Contact): Promise<Opportunity | undefined> {
  if (!c.accountId) return undefined;
  const opps = await deps.crm.openOpportunitiesForAccount(c.accountId);
  const mine = opps.filter((o) => o.contactId === c.id);
  const pool = mine.length ? mine : opps;
  return pool.find((o) => o.salesOsManaged) ?? pool[0];
}

export async function resolveByEmails(deps: Pick<Deps, "crm">, emails: string[]): Promise<Resolution> {
  const ext = await externalEmails(deps, emails);
  if (ext.length === 0) return { kind: "unmatched", externalEmails: [] };
  const { leads, contacts } = await deps.crm.findByEmails(ext);
  for (const c of contacts) {
    const opp = await opportunityForContact(deps, c);
    if (opp) return { kind: "opportunity", ref: { type: "opportunity", id: opp.id }, opportunity: opp, contact: c };
  }
  const open = leads.filter((l) => !l.converted).sort((a, b) => Number(b.salesOsManaged) - Number(a.salesOsManaged));
  if (open[0]) return { kind: "lead", ref: { type: "lead", id: open[0].id }, lead: open[0] };
  if (contacts.length) return { kind: "contact_only", contacts };
  return { kind: "unmatched", externalEmails: ext };
}

/** For a converted lead: find the deal created from it (lead email, then contact, then the account's open deals). */
export async function opportunityForConvertedLead(deps: Pick<Deps, "crm">, lead: Lead): Promise<Opportunity | undefined> {
  if (!lead.email) return undefined;
  const { contacts } = await deps.crm.findByEmails([lead.email]);
  for (const c of contacts) {
    const opp = await opportunityForContact(deps, c);
    if (opp) return opp;
  }
  return undefined;
}

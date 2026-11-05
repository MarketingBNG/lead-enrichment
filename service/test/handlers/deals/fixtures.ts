/** Shared fixtures for the deals/review tests. */
import type { EventType } from "../../../src/schemas/events.js";
import type { RecordRef } from "../../../src/schemas/canonical.js";
import type { MeetingIntel } from "../../../src/ports/index.js";
import { makeEvent } from "../../../src/util/envelope.js";
import { makeTestDeps, type TestDeps } from "../../helpers/deps.js";

export function setup(): TestDeps { return makeTestDeps(); }

export async function publish(t: TestDeps, type: EventType, object: RecordRef, key: string, data: Record<string, unknown>) {
  await t.deps.bus.publish(makeEvent(t.deps, { type, source: "system", object, key, data }));
  return t.drain();
}

export const SENTENCES = [
  { speaker: "Priya Buyer", text: "Our main problem is that invoice reconciliation is fully manual today.", startSeconds: 12 },
  { speaker: "Riya Rep", text: "How soon would you want to fix that?", startSeconds: 30 },
  { speaker: "Priya Buyer", text: "We need something live within the next month.", startSeconds: 41 },
  { speaker: "Priya Buyer", text: "Our CFO has set aside budget for this.", startSeconds: 55 },
];

export function meeting(providerRef: string, attendeeEmails: string[]): MeetingIntel {
  return {
    providerRef, title: "Discovery call", meetingTime: "2026-03-01T09:00:00.000Z", attendeeEmails,
    summary: "Discussed invoice reconciliation.", actionItems: ["Send case study"], sentences: SENTENCES,
  };
}

/** A contact at an account with an open, managed deal at discovery owned by rep_1. */
export function seedDeal(t: TestDeps, over: Record<string, unknown> = {}) {
  const account = t.crm.addAccount({ name: "Acme Ltd", domain: "acme.example" });
  const contact = t.crm.addContact({ firstName: "Priya", lastName: "Buyer", email: "priya@acme.example", accountId: account.id });
  const opp = t.crm.addOpportunity({
    name: "Acme - reconciliation", accountId: account.id, contactId: contact.id, stage: "discovery", ownerId: "rep_1",
    salesOsManaged: true, ...over,
  });
  return { account, contact, opp };
}

export function seedLead(t: TestDeps, over: Record<string, unknown> = {}) {
  return t.crm.addLead({
    firstName: "Lena", lastName: "Lead", company: "Beta Co", domain: "beta.example", email: "lena@beta.example",
    status: "contacted", salesOsManaged: true, ownerId: "rep_1", source: "apollo", ...over,
  });
}

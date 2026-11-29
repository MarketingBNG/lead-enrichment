/**
 * Same-person check for leads: the same email (case-insensitive) or the same phone (last 10 digits) as another OPEN lead
 * that is already researched. Callers use it to skip a second paid research / a second allocation and say why.
 * Read-only: nothing here writes to Zoho or the stores.
 */
import type { Deps } from "../deps.js";
import type { ListedLead } from "../ports/index.js";
import { isFreeMail } from "../core/gate.js";

export const phoneKey = (p: string | undefined | null): string => (p ?? "").replace(/\D/g, "").slice(-10);
export const emailKey = (e: string | undefined | null): string => (e ?? "").trim().toLowerCase();

/** Shared mailboxes: many different people use these, so a match on them says nothing about "same person". */
const ROLE_LOCAL = /^(info|sales|contact|admin|hello|support|office|hr|accounts?|enquiries|enquiry|mail|team|service|billing|marketing)$/;
/** A phone number on more than this many leads is a shared line (office switchboard), not a same-person signal. */
export const MAX_LEADS_PER_PHONE = 2;
const usableEmail = (deps: Pick<Deps, "config">, email: string): boolean =>
  !!email && email.includes("@") && !ROLE_LOCAL.test(email.split("@")[0]!) && !isFreeMail(email, deps.config.enrichment.gate.freeMailDomains);

export interface DuplicateOf { leadId: string; by: "email" | "phone"; reason: string }

/** The already-researched open lead this one duplicates, or null. Best effort: any lookup failure means "not a duplicate". */
export async function findResearchedDuplicate(
  deps: Pick<Deps, "stores" | "config" | "log">,
  lead: { id: string; email?: string | null; phone?: string | null },
): Promise<DuplicateOf | null> {
  const mirror = deps.stores.leadMirror;
  if (!mirror) return null;
  try {
    const email = emailKey(lead.email), phone = phoneKey(lead.phone);
    const found = new Map<string, { l: ListedLead; by: "email" | "phone" }>();
    if (usableEmail(deps, email)) {
      const r = await mirror.query({ search: email, excludeConverted: true, excludeStatuses: deps.config.enrichment.excludedStatuses, limit: 25 });
      for (const l of r.items) if (emailKey(l.email) === email) found.set(l.id, { l, by: "email" });
    }
    if (phone.length === 10) {
      const onPhone = await mirror.byPhoneDigits([phone]);
      const distinct = new Set([...onPhone.map((l) => l.id), lead.id]);
      if (distinct.size <= MAX_LEADS_PER_PHONE) for (const l of onPhone) if (!found.has(l.id)) found.set(l.id, { l, by: "phone" });
    }
    const excluded = new Set(deps.config.enrichment.excludedStatuses);
    const others = [...found.values()].filter(({ l }) => l.id !== lead.id && !l.converted && !(l.rawStatus && excluded.has(l.rawStatus)));
    if (!others.length) return null;
    const rows = await deps.stores.research.forLeads(others.map((o) => o.l.id), { slim: true });
    for (const o of others) {
      if ((rows[o.l.id] ?? []).some((r) => r.status === "done" || r.status === "skipped")) {
        return { leadId: o.l.id, by: o.by, reason: `Same ${o.by === "email" ? "email" : "phone number"} as lead ${o.l.id}, which is already researched; not researched or allocated again.` };
      }
    }
  } catch (e) {
    deps.log.warn({ leadId: lead.id, err: e instanceof Error ? e.message : String(e) }, "duplicate check failed; treating as not a duplicate");
  }
  return null;
}

/** Cheap yes/no form for callers that only need to skip (e.g. allocation). Same best-effort rules. */
export async function isKnownDuplicate(deps: Pick<Deps, "stores" | "config" | "log">, lead: { id: string; email?: string | null; phone?: string | null }): Promise<boolean> {
  return (await findResearchedDuplicate(deps, lead)) !== null;
}

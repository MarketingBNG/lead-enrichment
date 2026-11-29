/**
 * Same-person check for leads: the same email (case-insensitive) or the same phone (last 10 digits) as another OPEN lead
 * that is already researched. Callers use it to skip a second paid research / a second allocation and say why.
 * Read-only: nothing here writes to Zoho or the stores.
 */
import type { Deps } from "../deps.js";
import type { ListedLead } from "../ports/index.js";

export const phoneKey = (p: string | undefined | null): string => (p ?? "").replace(/\D/g, "").slice(-10);
export const emailKey = (e: string | undefined | null): string => (e ?? "").trim().toLowerCase();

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
    if (email) {
      const r = await mirror.query({ search: email, excludeConverted: true, excludeStatuses: deps.config.enrichment.excludedStatuses, limit: 25 });
      for (const l of r.items) if (emailKey(l.email) === email) found.set(l.id, { l, by: "email" });
    }
    if (phone.length === 10) {
      for (const l of await mirror.byPhoneDigits([phone])) if (!found.has(l.id)) found.set(l.id, { l, by: "phone" });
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

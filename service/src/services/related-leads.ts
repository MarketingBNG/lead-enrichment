/**
 * "Seen before" check for the lead page: other leads in the local copy that are the same person (same email or phone) or the same
 * company (same company email domain), INCLUDING converted, lost and closed ones. A lead from a past client is not a cold lead.
 *
 * Unlike the same-person check in duplicates.ts (which only looks at open, researched leads to save a second research), this one
 * looks at everything and changes nothing: it only feeds a banner. Read-only and best effort: any failure means "no banner".
 * A wrong "returning client" is worse than none, so placeholder and shared emails and phone numbers never match.
 * It covers people who came in through the lead list. Clients created directly as contacts in the CRM are not in the copy.
 */
import type { Deps } from "../deps.js";
import type { ListedLead } from "../ports/index.js";
import { isFreeMail } from "../core/gate.js";
import { emailKey, phoneKey } from "./duplicates.js";
import { dealOutcome, type DealOutcome } from "./sales-report.js";

export type RelatedKind = "client" | "deal" | "lost_deal" | "open" | "closed";
export interface RelatedLead {
  leadId: string;
  /** null when the viewer may not see the other lead's details (see `restricted`). */
  name: string | null;
  company: string | null;
  /** What matched: the same email, the same phone number, or another person at the same company (email domain). */
  by: "email" | "phone" | "company";
  /** client = became a deal that was won; deal = became a deal (still open, or its details are not copied); lost_deal = became a deal that was lost; open / closed = still a lead. */
  kind: RelatedKind;
  /** The lead's status label as the CRM shows it. */
  status: string | null;
  /** Who handled it: the deal's owner when there is one, else the lead's owner. */
  ownerName: string | null;
  createdAt: string | null;
  convertedAt: string | null;
  deal: { name: string | null; stage: string | null; outcome: DealOutcome; lossReason: string | null } | null;
  /** True when the viewer does not own this lead: only what matched, what became of it, who handled it and when are given. */
  restricted?: true;
}

/** Shared mailboxes (info@, sales@): a match on them is the same company, not the same person. */
const ROLE_LOCAL = /^(info|sales|contact|admin|hello|support|office|hr|accounts?|enquiries|enquiry|mail|team|service|billing|marketing)$/;
/** Addresses typed in to fill a required field: they identify nobody, and their domain is not a company. */
const PLACEHOLDER_LOCAL = /^(test|testing|na|n\/a|none|null|noemail|no-?reply|nomail|demo|example|sample|abc|xyz|asdf|unknown|dummy|fake|email|user|x+|a+)$/;
const PLACEHOLDER_DOMAIN = /^(test|testing|example|na|none|noemail|nomail|abc|xyz|dummy|fake|domain|email|mail|x+)\.(com|org|net|in|co|io)$/;
/** One email on more other leads than this is shared (an agency, an assistant, a family address), not one person. */
const MAX_OTHERS_PER_EMAIL = 3;
/** One phone number on more other leads than this is a shared line (switchboard, agency), not one person. */
const MAX_OTHERS_PER_PHONE = 2;
/** A company domain on more leads than this is a platform or a very large employer: the match says little. */
const MAX_LEADS_PER_DOMAIN = 15;
export const MAX_RELATED = 5;

/** 9999999999, 0000000000, 1234567890 and the like: typed in to fill a required field. */
export function isPlaceholderPhone(last10: string): boolean {
  return new Set(last10).size <= 3 || "01234567890123456789".includes(last10) || "98765432109876543210".includes(last10);
}

const KIND_RANK: Record<RelatedKind, number> = { client: 0, deal: 1, open: 2, lost_deal: 3, closed: 4 };
const BY_RANK: Record<RelatedLead["by"], number> = { email: 0, phone: 1, company: 2 };

function kindOf(l: ListedLead, closed: Set<string>): RelatedKind {
  if (l.converted) {
    const o = dealOutcome(l.deal?.stage);
    return o === "won" ? "client" : o === "lost" ? "lost_deal" : "deal";
  }
  return l.rawStatus && closed.has(l.rawStatus) ? "closed" : "open";
}

export interface RelatedOptions {
  /** Id -> name of the people who own leads and deals. */
  ownerNames?: Map<string, string>;
  /**
   * May the viewer see this other lead's details? Salespeople only see their own leads elsewhere in the app, so for a lead that is
   * not theirs the banner gives only what matched, what became of it, who handled it and when. Default: everything is shown.
   */
  canSee?: (lead: ListedLead) => boolean;
}

export async function findRelatedLeads(
  deps: Pick<Deps, "stores" | "config" | "log">,
  lead: { id: string; email?: string | null; phone?: string | null },
  opts: RelatedOptions = {},
): Promise<RelatedLead[]> {
  const mirror = deps.stores.leadMirror;
  if (!mirror) return [];
  try {
    const ownerNames = opts.ownerNames ?? new Map<string, string>();
    const free = deps.config.enrichment.gate.freeMailDomains;
    const email = emailKey(lead.email), phone = phoneKey(lead.phone);
    const [local, domain] = email.includes("@") ? (email.split("@") as [string, string]) : ["", ""];
    const placeholder = !local || !domain || PLACEHOLDER_LOCAL.test(local) || PLACEHOLDER_DOMAIN.test(domain);
    const personal = !placeholder && !ROLE_LOCAL.test(local);
    const companyDomain = !placeholder && !isFreeMail(email, free) ? domain : "";
    const found = new Map<string, { l: ListedLead; by: RelatedLead["by"] }>();
    const add = (l: ListedLead, by: RelatedLead["by"]) => {
      if (l.id === lead.id) return;
      const cur = found.get(l.id);
      if (!cur || BY_RANK[by] < BY_RANK[cur.by]) found.set(l.id, { l, by });
    };

    if (personal) {
      const r = await mirror.query({ search: email, limit: 25 });
      const same = r.items.filter((l) => l.id !== lead.id && emailKey(l.email) === email);
      if (same.length <= MAX_OTHERS_PER_EMAIL) for (const l of same) add(l, "email");
    }
    if (phone.length === 10 && !isPlaceholderPhone(phone)) {
      const onPhone = (await mirror.byPhoneDigits([phone])).filter((l) => l.id !== lead.id);
      if (onPhone.length <= MAX_OTHERS_PER_PHONE) for (const l of onPhone) add(l, "phone");
    }
    if (companyDomain) {
      const r = await mirror.query({ search: `@${companyDomain}`, limit: MAX_LEADS_PER_DOMAIN + 1 });
      const same = r.items.filter((l) => l.id !== lead.id && emailKey(l.email).split("@")[1] === companyDomain);
      if (same.length <= MAX_LEADS_PER_DOMAIN && !r.nextCursor) for (const l of same) add(l, "company");
    }

    const closed = new Set(deps.config.enrichment.excludedStatuses);
    const time = (l: ListedLead) => Date.parse(l.convertedAt ?? l.createdAt ?? "") || 0;
    return [...found.values()]
      .map(({ l, by }) => ({ l, by, kind: kindOf(l, closed) }))
      // Another person at the same company only matters when the company is, or was, in a deal or is being worked right now.
      .filter((x) => x.by !== "company" || x.kind !== "closed")
      .sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || BY_RANK[a.by] - BY_RANK[b.by] || time(b.l) - time(a.l) || a.l.id.localeCompare(b.l.id))
      .slice(0, MAX_RELATED)
      .map(({ l, by, kind }): RelatedLead => {
        const owner = l.deal?.ownerId ?? l.ownerId;
        const open = opts.canSee ? opts.canSee(l) : true;
        const deal = l.converted && l.deal ? { outcome: dealOutcome(l.deal.stage) } : null;
        return {
          leadId: l.id,
          name: open ? [l.firstName, l.lastName].filter(Boolean).join(" ").trim() || l.id : null,
          company: open ? l.company?.trim() || null : null,
          by, kind,
          status: open ? l.rawStatus ?? null : null,
          ownerName: owner ? ownerNames.get(owner) ?? null : null,
          createdAt: l.createdAt ?? null,
          convertedAt: l.convertedAt ?? null,
          deal: deal && { name: open ? l.deal!.name ?? null : null, stage: open ? l.deal!.stage ?? null : null, outcome: deal.outcome, lossReason: open ? l.deal!.lossReason ?? null : null },
          ...(open ? {} : { restricted: true as const }),
        };
      });
  } catch (e) {
    deps.log.warn({ leadId: lead.id, err: e instanceof Error ? e.message : String(e) }, "related-leads check failed; showing no banner");
    return [];
  }
}

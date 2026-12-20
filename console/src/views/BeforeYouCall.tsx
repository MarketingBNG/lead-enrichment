import type { DecisionMakerContact, LeadForm, ResearchData, ResearchSummary } from "../types";
import { bestContact, ContactActions, LocalTimeChip } from "../contact";
import { OpenInZoho } from "../zoho";
import { lastContactLabel } from "../lastContact";
import { SERVICE_LABEL, SOURCE_LABEL, tierOf, whyFactors, type TitleRole } from "./Leads";

const TIMELINE_LABEL: Record<string, string> = { now: "Wants to start now", "30d": "Within 30 days", "3m": "Within 3 months", exploring: "Only exploring" };

/** Up to three people to ask for, best first (confirmed decision makers before the rest). */
export function topDecisionMakers(list?: DecisionMakerContact[] | null): DecisionMakerContact[] {
  const rank = (c: DecisionMakerContact) => (c.decisionMaker === "yes" ? 0 : c.decisionMaker === "likely" ? 1 : 2);
  return [...(list ?? [])].filter((c) => c.name?.trim() && c.decisionMaker !== "unlikely").sort((a, b) => rank(a) - rank(b)).slice(0, 3);
}


/** Everything a rep needs in the first 30 seconds before dialling. Research details stay below this block. */
export function BeforeYouCall({ lead, research, data, fields, role, lastContactAt, phoneBar = false, showZoho = true, brief = false, showTier = true }: {
  /** False when the page header already shows the tier (the lead page's gate badge). */
  showTier?: boolean;
  /** Side card: only what is needed to make the call (no lead source, no list of blank form fields). */
  brief?: boolean;
  /** False when the caller already offers Open in Zoho elsewhere (the lead popup's ... menu). */
  showZoho?: boolean;
  /** True when a fixed bottom bar already gives Call / WhatsApp / Email on phones (hides the duplicate row there). */
  phoneBar?: boolean;
  lead: { id?: string; phone?: string; email?: string; country?: string; form?: LeadForm; leadSource?: string };
  research?: ResearchSummary | null;
  data?: ResearchData | null;
  fields?: Record<string, { value: unknown } | undefined>;
  role?: TitleRole;
  lastContactAt?: string | null;
}) {
  const form = lead.form;
  const services = (form?.services ?? []).map((s) => SERVICE_LABEL[s] ?? s);
  const source = form?.source && form.source !== "unknown" ? (SOURCE_LABEL[form.source] ?? form.source) : lead.leadSource?.trim() || "";
  const timeline = form?.timeline ? TIMELINE_LABEL[form.timeline] ?? form.timeline : "";
  const dms = topDecisionMakers(data?.decisionMakers);
  const why = research && research.gate ? whyFactors(research, role) : null;
  const tier = tierOf(research?.priority);
  const tierLabel = why ? (research?.gate === "pass" && tier ? `Tier ${tier}${tier === "A" ? " · call first" : ""}` : why.headline) : "Not researched yet";
  const tierTone = research?.gate === "pass" ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : why ? "bg-amber-500/10 text-amber-800 dark:text-amber-300" : "bg-muted text-muted-foreground";
  const last = lastContactLabel(lastContactAt).replace(/^Last contact: /, "");
  const known: Array<[string, string]> = [];
  const missing: string[] = [];
  (services.length ? known.push(["Wants", services.join(", ")]) : missing.push("service"));
  (source ? known.push(["Came from", source + (form?.referrer ? ` (${form.referrer})` : "")]) : missing.push("source"));
  (timeline ? known.push(["Timeline", timeline]) : missing.push("timeline"));
  known.push(["Last contact", last]);
  return (
    <section aria-label="Before you call" className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {/* Hidden on phones when the bottom bar is shown; the time hint and tier stay. */}
        <div className={`flex flex-wrap items-center gap-2${phoneBar ? " max-md:hidden" : ""}`}>
          <ContactActions {...bestContact(lead, fields)} />
          {showZoho && <OpenInZoho id={lead.id} />}
        </div>
        <LocalTimeChip className="inline-flex" phone={bestContact(lead, fields).phone} country={lead.country} />
        {showTier && <span className={`inline-block rounded-full px-3 py-1 text-sm font-semibold ${tierTone}`}>{tierLabel}</span>}
      </div>
      <div className="grid gap-4 sm:grid-cols-2 sm:gap-6">
      <div>
        <p className="text-sm font-medium text-muted-foreground">Ask for</p>
        {dms.length
          ? <ul className="mt-1 space-y-1">{dms.map((c, i) => <li key={`${c.name}-${i}`} className="text-base"><span className="font-semibold">{c.name}</span>{c.title ? <span className="text-muted-foreground">, {c.title}</span> : null}</li>)}</ul>
          : <p className="mt-1 text-base text-muted-foreground">No decision maker found yet.</p>}
      </div>
      <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-6 gap-y-2 text-base">
        {known.filter(([k]) => !brief || k !== "Came from").map(([k, v]) => <div key={k} className="contents"><dt className="text-sm font-medium text-muted-foreground">{k}</dt><dd className="min-w-0 break-words">{v}</dd></div>)}
      </dl>
      </div>
      {!brief && missing.length > 0 && <p className="text-sm text-muted-foreground">Not given on the form: {missing.join(", ")}.</p>}
    </section>
  );
}

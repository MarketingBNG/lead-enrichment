import type { DecisionMakerContact, LeadForm, ResearchData, ResearchSummary } from "../types";
import { bestContact, ContactActions } from "../contact";
import { OpenInZoho } from "../zoho";
import { lastContactLabel } from "../lastContact";
import { SERVICE_LABEL, SOURCE_LABEL, tierOf, whyFactors, type TitleRole } from "./Leads";

const TIMELINE_LABEL: Record<string, string> = { now: "Wants to start now", "30d": "Within 30 days", "3m": "Within 3 months", exploring: "Only exploring" };

/** Up to three people to ask for, best first (confirmed decision makers before the rest). */
export function topDecisionMakers(list?: DecisionMakerContact[] | null): DecisionMakerContact[] {
  const rank = (c: DecisionMakerContact) => (c.decisionMaker === "yes" ? 0 : c.decisionMaker === "likely" ? 1 : 2);
  return [...(list ?? [])].filter((c) => c.name?.trim() && c.decisionMaker !== "unlikely").sort((a, b) => rank(a) - rank(b)).slice(0, 3);
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-words text-[15px] leading-relaxed text-foreground">{children}</dd>
    </div>
  );
}

/** Everything a rep needs in the first 30 seconds before dialling. Research details stay below this block. */
export function BeforeYouCall({ lead, research, data, fields, role, lastContactAt, phoneBar = false, showZoho = true }: {
  /** False when the caller already offers Open in Zoho elsewhere (the lead popup's ... menu). */
  showZoho?: boolean;
  /** True when a fixed bottom bar already gives Call / WhatsApp / Email on phones (hides the duplicate row there). */
  phoneBar?: boolean;
  lead: { id?: string; phone?: string; email?: string; form?: LeadForm; leadSource?: string };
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
  const opener = data?.outreach?.openingLine?.trim();
  const dms = topDecisionMakers(data?.decisionMakers);
  const why = research && research.gate ? whyFactors(research, role) : null;
  const tier = tierOf(research?.priority);
  return (
    <section aria-label="Before you call" className="rounded-lg border bg-card p-5">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Before you call</h3>
      <div className={`mt-3 flex flex-wrap items-center gap-2${phoneBar ? " max-md:hidden" : ""}`}>
        <ContactActions {...bestContact(lead, fields)} />
        {showZoho && <OpenInZoho id={lead.id} />}
      </div>
      <div className="mt-5 space-y-4">
        <div className="min-w-0">
          <p className="text-lg font-bold">{why ? (research?.gate === "pass" && tier ? `Tier ${tier}${tier === "A" ? ": call first" : ""}` : why.headline) : "Not researched yet"}</p>
          {why?.rule && <p className="mt-0.5 text-[15px] leading-relaxed text-foreground/80">{why.rule}</p>}
        </div>
        <dl className="grid gap-4 sm:grid-cols-2">
          <Fact label="Services asked">{services.length ? services.join(", ") : <span className="text-muted-foreground">Not stated</span>}</Fact>
          <Fact label="Lead source">{source || <span className="text-muted-foreground">Unknown</span>}{form?.referrer ? ` (${form.referrer})` : ""}</Fact>
          <Fact label="Timeline">{timeline || <span className="text-muted-foreground">Not stated</span>}</Fact>
          <Fact label="Last contact">{lastContactLabel(lastContactAt).replace(/^Last contact: /, "")}</Fact>
        </dl>
        <Fact label="Say this first">
          {opener ? <span className="block border-l-2 border-primary/40 pl-3">"{opener}"</span> : <span className="text-muted-foreground">No opening line yet. It appears after research.</span>}
        </Fact>
        <Fact label="Ask for">
          {dms.length
            ? <ul className="space-y-0.5">{dms.map((c, i) => <li key={`${c.name}-${i}`}><span className="font-medium">{c.name}</span>{c.title ? <span className="text-muted-foreground"> · {c.title}</span> : null}</li>)}</ul>
            : <span className="text-muted-foreground">No decision maker found yet.</span>}
        </Fact>
      </div>
    </section>
  );
}

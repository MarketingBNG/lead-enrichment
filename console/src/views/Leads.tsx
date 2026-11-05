import { useState, type FormEvent } from "react";
import { api } from "../api";
import { href, navigate } from "../router";
import type { EnqueueResult, EnrichmentUsage, LeadRow, Me } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, useAsync } from "../ui";

export const PROVIDER_LABEL: Record<string, string> = { apollo: "Apollo", clay: "Clay" };

export function leadName(l: Pick<LeadRow, "firstName" | "lastName">): string {
  return [l.firstName, l.lastName].filter(Boolean).join(" ") || "(no name)";
}

function usedFor(u: EnrichmentUsage, provider: string, bucket?: string): number {
  return u.used.filter((x) => x.provider === provider && (!bucket || x.bucket === bucket)).reduce((a, x) => a + x.used, 0);
}

/** True when every active provider has used its on-demand cap today. */
export function onDemandCapped(u?: EnrichmentUsage): boolean {
  if (!u || u.providers.length === 0) return false;
  return u.providers.every((p) => usedFor(u, p, "on_demand") >= u.caps.on_demand);
}

export function usageTooltip(u?: EnrichmentUsage): string {
  if (!u) return "";
  if (u.providers.length === 0) return "No enrichment provider is configured (set APOLLO_API_KEY or CLAY_TABLE_WEBHOOK_URL).";
  return u.providers
    .map((p) => `${PROVIDER_LABEL[p] ?? p}: on-demand ${usedFor(u, p, "on_demand")}/${u.caps.on_demand}, new ${usedFor(u, p, "new")}/${u.caps.new}, backfill ${usedFor(u, p, "backfill")}/${u.caps.backfill}`)
    .join("\n") + `\nCaps reset at 00:00 UTC (today is ${u.day}).`;
}

export function UsageWidget({ usage }: { usage?: EnrichmentUsage }) {
  if (!usage) return null;
  if (usage.providers.length === 0) return <Badge tone="warn">Enrichment off: no provider configured</Badge>;
  const total = usage.caps.new + usage.caps.backfill + usage.caps.on_demand;
  return (
    <div className="row" title={usageTooltip(usage)}>
      <span className="muted small">Credits used today</span>
      {usage.providers.map((p) => {
        const used = usedFor(usage, p);
        return (
          <Badge key={p} tone={used >= total ? "danger" : used >= total * 0.8 ? "warn" : "neutral"}>
            {PROVIDER_LABEL[p] ?? p} {used}/{total}
          </Badge>
        );
      })}
    </div>
  );
}

export function EnrichmentBadge({ status, lastEnrichedAt }: { status?: string; lastEnrichedAt?: string | null }) {
  if (status === "requested") return <Badge tone="info">Pending</Badge>;
  if (lastEnrichedAt) return <Badge tone="ok">Enriched {fmtDate(lastEnrichedAt)}</Badge>;
  return <Badge>Not enriched</Badge>;
}

export function enqueueMessage(r: EnqueueResult): string {
  switch (r.status) {
    case "queued": {
      const names = r.providers.filter((p) => p.status === "queued").map((p) => PROVIDER_LABEL[p.provider] ?? p.provider);
      return `Queued for ${names.join(" and ") || "enrichment"}.`;
    }
    case "capped": return "Today's enrichment cap is reached. Try again tomorrow.";
    case "user_capped": return "You've reached your own enrichment limit for today. Try again tomorrow.";
    case "too_soon": return "This lead was enriched too recently to force again.";
    case "skipped_recent": return "Enriched recently; skipped to save credits.";
    case "already_requested": return "Already requested today.";
    case "excluded": return "This lead's status is excluded from enrichment.";
    case "no_providers": return "No enrichment provider is configured.";
    case "not_found": return "Lead not found in Zoho.";
    default: return String(r.status);
  }
}

function EnrichButton({ lead, usage, onDone }: { lead: LeadRow; usage?: EnrichmentUsage; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string>();
  const capped = onDemandCapped(usage);
  const off = usage !== undefined && usage.providers.length === 0;
  return (
    <span className="row">
      <button
        className="btn btn-sm"
        disabled={busy || capped || off || lead.enrichment?.status === "requested"}
        title={capped ? `Daily on-demand cap reached.\n${usageTooltip(usage)}` : usageTooltip(usage)}
        onClick={async () => {
          setBusy(true); setMsg(undefined);
          try { setMsg(enqueueMessage(await api.enrichLead(lead.id))); onDone(); }
          catch (e) { setMsg(e instanceof Error ? e.message : String(e)); }
          finally { setBusy(false); }
        }}
      >{busy ? "Queuing…" : "Enrich"}</button>
      {msg && <span className="muted small" role="status">{msg}</span>}
    </span>
  );
}

type Filters = { search?: string; status?: string; enriched?: "yes" | "no" };

export function LeadsPage(_props: { me: Me }) {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [enriched, setEnriched] = useState<"" | "yes" | "no">("");
  const [applied, setApplied] = useState<Filters>({});
  const [cursors, setCursors] = useState<string[]>([]); // cursors of pages after the first
  const cursor = cursors[cursors.length - 1];
  const leads = useAsync(() => api.listLeads({ ...applied, cursor }), [JSON.stringify(applied), cursor]);
  const usage = useAsync(() => api.enrichmentUsage(), []);
  const reloadAll = () => { leads.reload(); usage.reload(); };

  const apply = (e: FormEvent) => {
    e.preventDefault();
    setCursors([]);
    const f: Filters = {};
    if (search.trim()) f.search = search.trim();
    if (status.trim()) f.status = status.trim();
    if (enriched) f.enriched = enriched;
    setApplied(f);
  };

  const items = leads.data?.items ?? [];
  const next = leads.data?.nextCursor ?? null;
  return (
    <section aria-labelledby="leads-h">
      <div className="page-head">
        <h1 id="leads-h">Leads</h1>
        <div className="row">
          <UsageWidget usage={usage.data} />
          <button className="btn btn-sm" onClick={reloadAll}>Refresh</button>
        </div>
      </div>
      <p className="muted small">
        Leads are read from Zoho CRM, which Sales OS never changes. Apollo and Clay enrichment is stored in Sales OS only.
      </p>
      <form className="row" onSubmit={apply} role="search" style={{ marginBottom: "1rem" }}>
        <label className="sr-only" htmlFor="l-search">Search</label>
        <input id="l-search" type="search" placeholder="Name, company or email" value={search} onChange={(e) => setSearch(e.target.value)} maxLength={100} />
        <label className="sr-only" htmlFor="l-status">Zoho Lead Status</label>
        <input id="l-status" placeholder="Zoho Lead Status" value={status} onChange={(e) => setStatus(e.target.value)} />
        <label className="sr-only" htmlFor="l-enriched">Enrichment</label>
        <select id="l-enriched" value={enriched} onChange={(e) => setEnriched(e.target.value as "" | "yes" | "no")}>
          <option value="">Any enrichment</option>
          <option value="yes">Enriched</option>
          <option value="no">Not enriched</option>
        </select>
        <button className="btn btn-primary btn-sm" type="submit">Apply</button>
      </form>
      {applied.enriched && <p className="muted small">The enrichment filter applies to each page of 50, so a page may show fewer rows.</p>}
      <ErrorBox error={leads.error ?? usage.error} />
      {leads.loading && !leads.data ? <Loading /> : items.length === 0 ? (
        <Empty>No leads match.</Empty>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>Name</th><th>Company</th><th>Status</th><th>Owner</th><th>Enrichment</th><th><span className="sr-only">Actions</span></th></tr>
            </thead>
            <tbody>
              {items.map((l) => (
                <tr key={l.id}>
                  <td>
                    <a href={href(`/leads/${l.id}`)} onClick={(e) => { e.preventDefault(); navigate(`/leads/${l.id}`); }}>{leadName(l)}</a>
                    {l.title && <div className="muted small">{l.title}</div>}
                  </td>
                  <td className="wrap">{l.company}</td>
                  <td>{l.rawStatus ?? l.legacyStatus ?? l.status ?? "—"}</td>
                  <td className="small">{l.ownerId ?? "—"}</td>
                  <td><EnrichmentBadge status={l.enrichment?.status} lastEnrichedAt={l.enrichment?.lastEnrichedAt} /></td>
                  <td><EnrichButton lead={l} usage={usage.data} onDone={reloadAll} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="row" style={{ marginTop: "1rem" }}>
        <button className="btn btn-sm" disabled={cursors.length === 0} onClick={() => setCursors((c) => c.slice(0, -1))}>Previous</button>
        <button className="btn btn-sm" disabled={!next} onClick={() => { if (next) setCursors((c) => [...c, next]); }}>Next</button>
      </div>
    </section>
  );
}

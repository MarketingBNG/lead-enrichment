import { useState, type FormEvent } from "react";
import { ChevronLeft, ChevronRight, Loader2, RefreshCw, Search, Sparkles } from "lucide-react";
import { api } from "../api";
import { href, navigate } from "../router";
import type { EnqueueResult, EnrichmentUsage, LeadRow, Me } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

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

/** Wraps a (possibly disabled) control in a tooltip; the span keeps hover working on disabled buttons. */
export function WithTip({ tip, children }: { tip?: string; children: React.ReactNode }) {
  if (!tip) return <>{children}</>;
  return (
    <Tooltip>
      <TooltipTrigger asChild><span className="inline-flex" tabIndex={-1}>{children}</span></TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}

export function UsageWidget({ usage }: { usage?: EnrichmentUsage }) {
  if (!usage) return null;
  if (usage.providers.length === 0) return <Badge tone="warn">Enrichment off: no provider configured</Badge>;
  const total = usage.caps.new + usage.caps.backfill + usage.caps.on_demand;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className="flex flex-wrap items-center gap-1.5 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" tabIndex={0} aria-label={usageTooltip(usage)}>
          <span className="text-xs text-muted-foreground">Credits used today</span>
          {usage.providers.map((p) => {
            const used = usedFor(usage, p);
            return (
              <Badge key={p} tone={used >= total ? "danger" : used >= total * 0.8 ? "warn" : "neutral"}>
                {PROVIDER_LABEL[p] ?? p} {used}/{total}
              </Badge>
            );
          })}
        </div>
      </TooltipTrigger>
      <TooltipContent>{usageTooltip(usage)}</TooltipContent>
    </Tooltip>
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

/** Toast for an enqueue result: queued is a success, everything else is informational. */
export function toastEnqueue(r: EnqueueResult) {
  const m = enqueueMessage(r);
  if (r.status === "queued") toastOk("Enrichment queued", m);
  else toastOk("Enrichment not queued", m);
}

function EnrichButton({ lead, usage, onDone }: { lead: LeadRow; usage?: EnrichmentUsage; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string>();
  const capped = onDemandCapped(usage);
  const off = usage !== undefined && usage.providers.length === 0;
  const tip = capped ? `Daily on-demand cap reached.\n${usageTooltip(usage)}` : usageTooltip(usage);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <WithTip tip={tip}>
        <Button
          size="sm"
          variant="outline"
          aria-label={`Enrich ${leadName(lead)}`}
          disabled={busy || capped || off || lead.enrichment?.status === "requested"}
          onClick={async () => {
            setBusy(true); setMsg(undefined);
            try { const r = await api.enrichLead(lead.id); setMsg(enqueueMessage(r)); toastEnqueue(r); onDone(); }
            catch (e) { setMsg(e instanceof Error ? e.message : String(e)); toastError(e, "Enrichment failed"); }
            finally { setBusy(false); }
          }}
        >{busy ? <Loader2 className="animate-spin" /> : <Sparkles />}{busy ? "Queuing…" : "Enrich"}</Button>
      </WithTip>
      {msg && <span className="text-xs text-muted-foreground" role="status">{msg}</span>}
    </div>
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
      <PageHeader id="leads-h" title="Leads">
        <UsageWidget usage={usage.data} />
        <Button size="sm" variant="outline" onClick={reloadAll} disabled={leads.loading}>
          <RefreshCw className={leads.loading ? "animate-spin" : undefined} /> Refresh
        </Button>
      </PageHeader>
      <p className="mb-4 text-sm text-muted-foreground">
        Leads are read from Zoho CRM, which Sales OS never changes. Apollo and Clay enrichment is stored in Sales OS only.
      </p>
      <form className="mb-4 grid gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_auto]" onSubmit={apply} role="search">
        <div className="relative">
          <Label className="sr-only" htmlFor="l-search">Search</Label>
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <Input id="l-search" type="search" className="pl-8" placeholder="Name, company or email" value={search} onChange={(e) => setSearch(e.target.value)} maxLength={100} />
        </div>
        <div>
          <Label className="sr-only" htmlFor="l-status">Zoho Lead Status</Label>
          <Input id="l-status" placeholder="Zoho Lead Status" value={status} onChange={(e) => setStatus(e.target.value)} />
        </div>
        <div>
          <Label className="sr-only" htmlFor="l-enriched">Enrichment</Label>
          <Select value={enriched || "any"} onValueChange={(v) => setEnriched(v === "any" ? "" : (v as "yes" | "no"))}>
            <SelectTrigger id="l-enriched" aria-label="Enrichment"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="any">Any enrichment</SelectItem>
              <SelectItem value="yes">Enriched</SelectItem>
              <SelectItem value="no">Not enriched</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <Button type="submit">Apply</Button>
      </form>
      {applied.enriched && <p className="mb-2 text-xs text-muted-foreground">The enrichment filter applies to each page of 50, so a page may show fewer rows.</p>}
      <ErrorBox error={leads.error ?? usage.error} />
      {leads.loading && !leads.data ? <Loading rows={6} /> : items.length === 0 ? (
        <Empty>No leads match.</Empty>
      ) : (
        <Card className="overflow-hidden">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead><TableHead>Company</TableHead><TableHead>Status</TableHead>
                <TableHead className="hidden md:table-cell">Owner</TableHead><TableHead>Enrichment</TableHead>
                <TableHead><span className="sr-only">Actions</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((l) => (
                <TableRow key={l.id}>
                  <TableCell>
                    <a className="font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                      href={href(`/leads/${l.id}`)} onClick={(e) => { e.preventDefault(); navigate(`/leads/${l.id}`); }}>{leadName(l)}</a>
                    {l.title && <div className="text-xs text-muted-foreground">{l.title}</div>}
                  </TableCell>
                  <TableCell className="max-w-[28rem] [overflow-wrap:anywhere]">{l.company}</TableCell>
                  <TableCell>{l.rawStatus ?? l.legacyStatus ?? l.status ?? "—"}</TableCell>
                  <TableCell className="hidden text-xs md:table-cell">{l.ownerId ?? "—"}</TableCell>
                  <TableCell><EnrichmentBadge status={l.enrichment?.status} lastEnrichedAt={l.enrichment?.lastEnrichedAt} /></TableCell>
                  <TableCell><EnrichButton lead={l} usage={usage.data} onDone={reloadAll} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      <nav className="mt-4 flex items-center gap-2" aria-label="Pagination">
        <Button size="sm" variant="outline" disabled={cursors.length === 0} onClick={() => setCursors((c) => c.slice(0, -1))}><ChevronLeft /> Previous</Button>
        <Button size="sm" variant="outline" disabled={!next} onClick={() => { if (next) setCursors((c) => [...c, next]); }}>Next <ChevronRight /></Button>
      </nav>
    </section>
  );
}

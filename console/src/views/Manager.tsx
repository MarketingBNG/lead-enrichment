import type React from "react";
import { RefreshCw } from "lucide-react";
import { api } from "../api";
import { alloc } from "../allocation";
import { InternalLink, leadsHref } from "../leadLinks";
import { cn } from "@/lib/utils";
import { STAGE_LABELS, type OpportunityStage } from "../types";
import { Bar, Empty, ErrorBox, Loading, PageHeader, pct, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SortHead, useSort } from "@/components/ui/sort-head";

const FUNNEL_ORDER = ["enriched", "qualified", "contacted", "engaged", "discovery", "won", "lost"];

const cap = (v: unknown) => (typeof v === "string" && v ? v.charAt(0).toUpperCase() + v.slice(1).replace(/_/g, " ") : "—");
const VIOLATION: Record<string, string> = { missing: "No next action", overdue: "Overdue" };

type Row = Record<string, unknown>;
interface Col { key: string; label: string; right?: boolean; text: (r: Row, owner: (id: unknown) => string) => string; show?: (r: Row, owner: (id: unknown) => string) => React.ReactNode }

/** Where a record opens: leads have a page; deals open their brief. */
function recordHref(r: Row): string | undefined {
  const ref = r.record as { type?: string; id?: string } | undefined;
  if (!ref?.id) return undefined;
  return ref.type === "lead" ? `/leads/${ref.id}` : ref.type === "opportunity" ? `/brief/opportunity/${ref.id}` : undefined;
}
const recordKind = (r: Row) => ((r.record as { type?: string } | undefined)?.type === "opportunity" ? "Deal" : "Lead");
const BASE: Col[] = [
  { key: "record", label: "Record", text: (r) => recordKind(r), show: (r) => { const h = recordHref(r); return h ? <a className="tap-link text-primary hover:underline" href={h}>{recordKind(r)}</a> : recordKind(r); } },
  { key: "name", label: "Name", text: (r) => String(r.name ?? "—"), show: (r) => { const h = recordHref(r); return h ? <a className="tap-link font-medium hover:underline" href={h}>{String(r.name ?? "—")}</a> : String(r.name ?? "—"); } },
  { key: "owner", label: "Owner", text: (r, o) => o(r.ownerId) },
];
const STALE_COLS: Col[] = [...BASE,
  { key: "days", label: "Days since activity", right: true, text: (r) => (typeof r.daysSinceActivity === "number" ? String(Math.round(r.daysSinceActivity)) : "—") },
  { key: "level", label: "Level", text: (r) => cap(r.level) }];
const OVERDUE_COLS: Col[] = [...BASE,
  { key: "problem", label: "Problem", text: (r) => VIOLATION[String(r.violation)] ?? cap(r.violation) },
  { key: "hours", label: "Overdue by", right: true, text: (r) => (typeof r.overdueHours === "number" ? `${Math.round(r.overdueHours)} h` : "—") }];

const rowHead = "text-sm font-medium normal-case tracking-normal text-foreground";
const num = "text-right tabular-nums whitespace-nowrap";

function RowsTable({ rows, caption, cols, owner }: { rows: Row[]; caption: string; cols: Col[]; owner: (id: unknown) => string }) {
  const st = useSort(rows, Object.fromEntries(cols.map((c) => [c.key, (r: Row) => { const v = c.text(r, owner); return c.right && v !== "—" ? parseFloat(v) : v === "—" ? undefined : v; }])));
  if (!rows.length) return <Empty>None.</Empty>;
  const view = (c: Col, r: Row) => (c.show ?? c.text)(r, owner);
  return (
    <>
    {/* Phones: one card per row instead of a wide table. */}
    <ul className="space-y-2 sm:hidden" aria-label={caption}>
      {st.sorted.map((r, i) => (
        <li key={i} className="rounded-lg border p-3 text-sm">
          {cols.map((c) => <div key={c.key} className="flex justify-between gap-3"><span className="text-muted-foreground">{c.label}</span><span className="min-w-0 break-words text-right">{view(c, r)}</span></div>)}
        </li>
      ))}
    </ul>
    <div className="hidden sm:block">
    <Table>
      <TableCaption className="sr-only">{caption}</TableCaption>
      <TableHeader><TableRow>{cols.map((c) => <SortHead key={c.key} k={c.key} label={c.label} sort={st.sort} onSort={st.toggle} className={c.right ? "text-right" : undefined} align={c.right ? "right" : undefined} />)}</TableRow></TableHeader>
      <TableBody>
        {st.sorted.map((r, i) => <TableRow key={i}>{cols.map((c) => <TableCell key={c.key} className={c.right ? num : "whitespace-nowrap"}>{view(c, r)}</TableCell>)}</TableRow>)}
      </TableBody>
    </Table>
    </div>
    </>
  );
}

/** A number tile. `to` makes the whole tile a link; `warn` (count above 0 that needs action) turns it warning-coloured. */
function Stat({ label, value, note, to, warn, hint }: { label: string; value: React.ReactNode; note?: string; to?: string; warn?: boolean; hint?: string }) {
  const body = (
    <Card className={cn("h-full p-4", warn && "border-warning/50 bg-warning/10", to && "transition-colors hover:border-primary/50 hover:bg-accent/40")}>
      <div className={cn("text-2xl font-bold tabular-nums", warn && "text-warning")}>{value}</div>
      <div className="text-xs text-muted-foreground">{label}</div>
      {note && <div className="mt-0.5 text-xs text-muted-foreground">{note}</div>}
    </Card>
  );
  if (!to) return body;
  const cls = "block min-w-0 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return to.startsWith("#")
    ? <a href={to} title={hint} className={cls} onClick={(e) => { e.preventDefault(); document.getElementById(to.slice(1))?.scrollIntoView({ behavior: "smooth", block: "start" }); }}>{body}</a>
    : <InternalLink to={to} title={hint} className={cls}>{body}</InternalLink>;
}

/** A share of records that were checked. Nothing to check = "Not measured" (never 100%). */
const measuredPct = (m: { covered: number; of: number } | undefined, fallback: number) => (m ? (m.of === 0 ? "Not measured" : pct(fallback)) : pct(fallback));
const measuredNote = (m: { covered: number; of: number } | undefined) => (m && m.of > 0 ? `${m.covered} of ${m.of} measured` : undefined);
const nf = (n: number) => n.toLocaleString("en-IN");

export function ManagerPage() {
  const o = useAsync(() => api.managerOverview(), []);
  const people = useAsync(() => Promise.all([api.leadOwners().catch(() => []), alloc.config().then((c) => c.reps).catch(() => [])]), []);
  const d = o.data;
  // Owner ids are Zoho user ids (or a rep key): show the person's name.
  const owner = (id: unknown): string => {
    if (typeof id !== "string" || !id) return "—";
    const [zoho, reps] = people.data ?? [[], []];
    const name = d?.ownerNames?.[id] ?? zoho.find((u) => u.id === id)?.name ?? reps.find((r) => r.zohoUserId === id || r.key === id)?.name;
    // Never show a bare id: until the names load it says "…"; an owner Zoho no longer lists is "Unknown owner ·1234"
    // (last 4 of the id) so two unknown owners never look like the same row.
    return name ?? (people.loading || o.loading ? "…" : `Unknown owner ·${id.slice(-4)}`);
  };
  const notMeasured = !!d?.nextActionMeasured && d.nextActionMeasured.leads.of + d.nextActionMeasured.opportunities.of === 0;
  return (
    <section aria-labelledby="mgr-h">
      <PageHeader id="mgr-h" title="Manager overview">
        <Button size="sm" variant="outline" onClick={o.reload} disabled={o.loading}>
          <RefreshCw className={o.loading ? "animate-spin" : undefined} /> Refresh
        </Button>
      </PageHeader>
      <ErrorBox error={o.error} onRetry={o.reload} />
      {o.loading && !d ? <Loading variant="stats" /> : d && (
        <>
          {d.leads ? (
            <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Stat to={leadsHref()} hint="Show these leads" label="Open leads" value={nf(d.leads.open)} note={`of ${nf(d.leads.total)} leads (${nf(d.leads.converted)} converted, ${nf(d.leads.closed)} closed)`} />
              <Stat to={leadsHref({ status: "untouched" })} hint="Show these leads" warn={d.leads.untouched > 0} label="Untouched" value={nf(d.leads.untouched)} note={d.leads.measured.n < d.leads.measured.of ? `${nf(d.leads.measured.n)} of ${nf(d.leads.measured.of)} measured` : undefined} />
              <Stat warn={d.leads.unassigned > 0} label="No owner" value={nf(d.leads.unassigned)} />
              <Stat label="Owners with open leads" value={d.leads.byOwner.filter((o) => o.ownerId).length} />
            </div>
          ) : (
            <div className="mb-4"><Empty>Lead numbers are not ready yet. They appear when the lead copy has finished loading.</Empty></div>
          )}
          <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Lead coverage" value={measuredPct(d.nextActionMeasured?.leads, d.nextActionCoverage.leads)} note={measuredNote(d.nextActionMeasured?.leads)} />
            <Stat label="Deal coverage" value={measuredPct(d.nextActionMeasured?.opportunities, d.nextActionCoverage.opportunities)} note={measuredNote(d.nextActionMeasured?.opportunities)} />
            <Stat to={d.stale.length ? "#stale" : undefined} hint="Jump to the list below" warn={d.stale.length > 0 && !notMeasured} label="Stale" value={notMeasured ? "Not measured" : d.stale.length} />
            <Stat to={d.overdue.length ? "#overdue" : undefined} hint="Jump to the list below" warn={d.overdue.length > 0 && !notMeasured} label="Overdue" value={notMeasured ? "Not measured" : d.overdue.length} />
          </div>
          <div className="grid items-start gap-4 lg:grid-cols-2 [&>*]:min-w-0">
            {d.leads && d.leads.byOwner.length > 0 && (
              <Card className="lg:col-span-2" aria-labelledby="own-h" role="region">
                <CardHeader>
                  <CardTitle id="own-h">Open leads by owner</CardTitle>
                  <CardDescription>Leads that are not converted and not closed (Dead, Lost, Junk, Looking for job).</CardDescription>
                </CardHeader>
                <CardContent>
                  <Table>
                    <TableCaption className="sr-only">Open and untouched leads per owner</TableCaption>
                    <TableHeader><TableRow><TableHead scope="col">Owner</TableHead><TableHead scope="col" className="text-right">Open</TableHead><TableHead scope="col" className="text-right">Untouched</TableHead></TableRow></TableHeader>
                    <TableBody>
                      {d.leads.byOwner.map((r) => (
                        <TableRow key={r.ownerId ?? "none"}>
                          <TableHead scope="row" className={rowHead}>{r.ownerId ? <InternalLink to={leadsHref({ owner: r.ownerId })} className="underline decoration-dotted underline-offset-4 hover:decoration-solid" title="Show this person's open leads">{owner(r.ownerId)}</InternalLink> : "No owner"}</TableHead>
                          <TableCell className={num}>{r.ownerId && r.open > 0 ? <InternalLink to={leadsHref({ owner: r.ownerId })} className="text-primary underline decoration-dotted underline-offset-4 hover:decoration-solid" title="Show these leads">{nf(r.open)}</InternalLink> : nf(r.open)}</TableCell>
                          <TableCell className={cn(num, r.untouched > 0 && "font-semibold text-warning")}>{r.ownerId && r.untouched > 0 ? <InternalLink to={leadsHref({ owner: r.ownerId, status: "untouched" })} className="underline decoration-dotted underline-offset-4 hover:decoration-solid" title="Show these leads">{nf(r.untouched)}</InternalLink> : nf(r.untouched)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            )}
            <Card aria-labelledby="cov-h" role="region">
              <CardHeader>
                <CardTitle id="cov-h">Next-action coverage</CardTitle>
                <CardDescription>Share of active records with an open next action (target 100%).</CardDescription>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableCaption className="sr-only">Next-action coverage</TableCaption>
                  <TableBody>
                    {(["leads", "opportunities"] as const).map((k) => (
                      <TableRow key={k}>
                        <TableHead scope="row" className={rowHead}>{k === "leads" ? "Leads" : "Opportunities"}</TableHead>
                        <TableCell className={num}>{measuredPct(d.nextActionMeasured?.[k], d.nextActionCoverage[k])}{measuredNote(d.nextActionMeasured?.[k]) ? <span className="block text-xs font-normal text-muted-foreground">{measuredNote(d.nextActionMeasured?.[k])}</span> : null}</TableCell>
                        <TableCell className="hidden sm:table-cell w-[40%] align-middle">{d.nextActionMeasured?.[k].of === 0 ? null : <Bar value={d.nextActionCoverage[k]} max={1} label={`${pct(d.nextActionCoverage[k])} coverage`} />}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>

            <Card aria-labelledby="fun-h" role="region">
              <CardHeader><CardTitle id="fun-h">Funnel</CardTitle></CardHeader>
              <CardContent>
                {(() => {
                  const keys = [...FUNNEL_ORDER.filter((k) => k in d.funnel), ...Object.keys(d.funnel).filter((k) => !FUNNEL_ORDER.includes(k))];
                  const max = Math.max(1, ...keys.map((k) => d.funnel[k] ?? 0));
                  return keys.length === 0 || keys.every((k) => !d.funnel[k]) ? <Empty>No funnel data yet.</Empty> : (
                    <Table>
                      <TableCaption className="sr-only">Funnel counts</TableCaption>
                      <TableBody>
                        {keys.map((k) => (
                          <TableRow key={k}>
                            <TableHead scope="row" className={rowHead}>{k}</TableHead>
                            <TableCell className={num}>{d.funnel[k]}</TableCell>
                            <TableCell className="hidden sm:table-cell w-[40%] align-middle"><Bar value={d.funnel[k] ?? 0} max={max} label={`${k}: ${d.funnel[k]}`} /></TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  );
                })()}
              </CardContent>
            </Card>

            <Card className="lg:col-span-2" aria-labelledby="age-h" role="region">
              <CardHeader><CardTitle id="age-h">Stage aging</CardTitle></CardHeader>
              <CardContent>
                {d.stageAging.length === 0 ? <Empty>No open deals.</Empty> : (() => {
                  const max = Math.max(1, ...d.stageAging.map((s) => s.avgDays));
                  return (
                    <Table>
                      <TableCaption className="sr-only">Average days in stage</TableCaption>
                      <TableHeader><TableRow><TableHead scope="col">Stage</TableHead><TableHead scope="col" className="text-right">Deals</TableHead><TableHead scope="col" className="text-right">Avg days</TableHead><TableHead scope="col" className="hidden sm:table-cell"><span className="sr-only">Chart</span></TableHead></TableRow></TableHeader>
                      <TableBody>
                        {d.stageAging.map((s) => (
                          <TableRow key={s.stage}>
                            <TableHead scope="row" className={rowHead}>{STAGE_LABELS[s.stage as OpportunityStage] ?? s.stage}</TableHead>
                            <TableCell className={num}>{s.count}</TableCell>
                            <TableCell className={num}>{s.avgDays.toFixed(1)}</TableCell>
                            <TableCell className="hidden sm:table-cell w-[35%] align-middle md:w-[45%]"><Bar value={s.avgDays} max={max} label={`${s.avgDays.toFixed(1)} days`} /></TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  );
                })()}
              </CardContent>
            </Card>

            <Card id="stale" className="scroll-mt-4 lg:col-span-2" aria-labelledby="stale-h" role="region">
              <CardHeader><CardTitle id="stale-h">Stale ({d.stale.length})</CardTitle></CardHeader>
              <CardContent><RowsTable rows={d.stale} caption="Stale records" cols={STALE_COLS} owner={owner} /></CardContent>
            </Card>
            <Card id="overdue" className="scroll-mt-4 lg:col-span-2" aria-labelledby="od-h" role="region">
              <CardHeader><CardTitle id="od-h">Overdue ({d.overdue.length})</CardTitle></CardHeader>
              <CardContent><RowsTable rows={d.overdue} caption="Overdue next actions" cols={OVERDUE_COLS} owner={owner} /></CardContent>
            </Card>
          </div>
        </>
      )}
    </section>
  );
}

import type React from "react";
import { RefreshCw } from "lucide-react";
import { api } from "../api";
import { STAGE_LABELS, type OpportunityStage } from "../types";
import { Bar, Empty, ErrorBox, Loading, PageHeader, pct, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SortHead, useSort } from "@/components/ui/sort-head";

const FUNNEL_ORDER = ["enriched", "qualified", "contacted", "engaged", "discovery", "won", "lost"];

function cell(v: unknown): React.ReactNode {
  if (v === null || v === undefined) return "—";
  if (typeof v === "object") {
    const o = v as { type?: string; id?: string };
    if (o.type && o.id) {
      const label = o.type.charAt(0).toUpperCase() + o.type.slice(1);
      return o.type === "lead" ? <a className="text-primary hover:underline" href={`/leads/${o.id}`}>{label}</a> : label;
    }
    return JSON.stringify(v);
  }
  return String(v);
}

function heading(k: string): string {
  return k.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

const rowHead = "text-sm font-medium normal-case tracking-normal text-foreground";
const num = "text-right tabular-nums whitespace-nowrap";

function RowsTable({ rows, caption }: { rows: Array<Record<string, unknown>>; caption: string }) {
  const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r)))).slice(0, 6);
  const st = useSort(rows, Object.fromEntries(cols.map((c) => [c, (r: Record<string, unknown>) => { const v = r[c]; return typeof v === "number" || typeof v === "string" || typeof v === "boolean" ? v : v == null ? undefined : JSON.stringify(v); }])));
  if (!rows.length) return <Empty>None.</Empty>;
  return (
    <>
    {/* Phones: one card per row instead of a wide table. */}
    <ul className="space-y-2 sm:hidden" aria-label={caption}>
      {rows.map((r, i) => (
        <li key={i} className="rounded-lg border p-3 text-sm">
          {cols.map((c) => <div key={c} className="flex justify-between gap-3"><span className="text-muted-foreground">{heading(c)}</span><span className="min-w-0 text-right">{cell(r[c])}</span></div>)}
        </li>
      ))}
    </ul>
    <div className="hidden sm:block">
    <Table>
      <TableCaption className="sr-only">{caption}</TableCaption>
      <TableHeader><TableRow>{cols.map((c) => <SortHead key={c} k={c} label={heading(c)} sort={st.sort} onSort={st.toggle} />)}</TableRow></TableHeader>
      <TableBody>
        {st.sorted.map((r, i) => <TableRow key={i}>{cols.map((c) => <TableCell key={c} className="whitespace-nowrap">{cell(r[c])}</TableCell>)}</TableRow>)}
      </TableBody>
    </Table>
    </div>
    </>
  );
}

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <Card className="p-4">
      <div className="text-2xl font-bold tabular-nums">{value}</div>
      <div className="text-xs text-muted-foreground">{label}</div>
    </Card>
  );
}

export function ManagerPage() {
  const o = useAsync(() => api.managerOverview(), []);
  const d = o.data;
  return (
    <section aria-labelledby="mgr-h">
      <PageHeader id="mgr-h" title="Manager overview">
        <Button size="sm" variant="outline" onClick={o.reload} disabled={o.loading}>
          <RefreshCw className={o.loading ? "animate-spin" : undefined} /> Refresh
        </Button>
      </PageHeader>
      <ErrorBox error={o.error} />
      {o.loading && !d ? <Loading rows={8} /> : d && (
        <>
          <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Lead coverage" value={pct(d.nextActionCoverage.leads)} />
            <Stat label="Deal coverage" value={pct(d.nextActionCoverage.opportunities)} />
            <Stat label="Stale" value={d.stale.length} />
            <Stat label="Overdue" value={d.overdue.length} />
          </div>
          <div className="grid gap-4 lg:grid-cols-2 [&>*]:min-w-0">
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
                        <TableCell className={num}>{pct(d.nextActionCoverage[k])}</TableCell>
                        <TableCell className="hidden sm:table-cell w-[40%] align-middle"><Bar value={d.nextActionCoverage[k]} max={1} label={`${pct(d.nextActionCoverage[k])} coverage`} /></TableCell>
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
                  return keys.length === 0 ? <Empty>No funnel data.</Empty> : (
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

            <Card className="lg:col-span-2" aria-labelledby="stale-h" role="region">
              <CardHeader><CardTitle id="stale-h">Stale ({d.stale.length})</CardTitle></CardHeader>
              <CardContent><RowsTable rows={d.stale} caption="Stale records" /></CardContent>
            </Card>
            <Card className="lg:col-span-2" aria-labelledby="od-h" role="region">
              <CardHeader><CardTitle id="od-h">Overdue ({d.overdue.length})</CardTitle></CardHeader>
              <CardContent><RowsTable rows={d.overdue} caption="Overdue next actions" /></CardContent>
            </Card>
          </div>
        </>
      )}
    </section>
  );
}

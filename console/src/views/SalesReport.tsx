"use client";
/** Sales report (managers): conversion by tier, rep ranking and a skill matrix for one month (India time). */
import { useMemo, useState } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { salesReportApi, SERVICES, SERVICE_LABEL, type Cell, type RepRow, type SourceRow, type ServiceKey, type TierKey } from "../sales-report";
import { AllocationOff } from "./Allocation";
import { navigate } from "../router";
import { Badge, Empty, ErrorBox, Loading, PageHeader, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SortHead, useSort } from "@/components/ui/sort-head";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

const TIER_LABEL: Record<TierKey, string> = { A: "Tier A", B: "Tier B", C: "Tier C", none: "No tier yet" };
const TIER_COLS: TierKey[] = ["A", "B", "C", "none"];

/** Last 12 months, this month first (India time). */
function monthOptions(): Array<{ value: string; label: string }> {
  const ist = new Date(Date.now() + 5.5 * 3_600_000);
  let y = ist.getUTCFullYear(), m = ist.getUTCMonth();
  return Array.from({ length: 12 }, () => {
    const value = `${y}-${String(m + 1).padStart(2, "0")}`;
    const label = new Date(Date.UTC(y, m, 1)).toLocaleString(undefined, { month: "long", year: "numeric", timeZone: "UTC" });
    if (--m < 0) { m = 11; y--; }
    return { value, label };
  });
}
const PCT = (n: number | null) => (n === null ? "—" : `${n}%`);
const MONEY = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 0 });
const MIN = (n: number | null) => (n === null ? "—" : n < 60 ? `${n} min` : `${Math.floor(n / 60)}h ${n % 60}m`);

/** Deals-by-stage rows for converted leads without a Deal snapshot (no outcome). "No deal data" = older servers. */
const NO_DEAL_ROWS = ["Converted without a Deal", "Deal not copied yet", "No deal data"];
const REASON_KIND = { lead_lost: "Lead lost", conversion_failed: "Did not convert", deal_lost: "Deal lost" } as const;

/** Phones: one small card per row (label + numbers) instead of a table wider than the screen. */
function PhoneCards({ items }: { items: Array<{ key: string; title: React.ReactNode; cells: Array<[string, React.ReactNode]> }> }) {
  return (
    <ul className="space-y-2 sm:hidden">
      {items.map((it) => (
        <li key={it.key} className="rounded-md border p-3">
          <div className="mb-2 break-words font-medium">{it.title}</div>
          <dl className="grid grid-cols-3 gap-x-2 gap-y-2 text-sm">
            {it.cells.map(([k, val]) => <div key={k}><dt className="text-xs text-muted-foreground">{k}</dt><dd className="tabular-nums">{val}</dd></div>)}
          </dl>
        </li>
      ))}
    </ul>
  );
}

/** Leads, deals, conversion and won numbers per campaign or lead source. */
function SourceTable({ title, label, rows, conv, deals, value }: { title: string; label: string; rows: SourceRow[]; conv: boolean; deals: boolean; value: boolean }) {
  const cells = (r: SourceRow): Array<[string, React.ReactNode]> => [["Leads", r.leads], ["Deals", conv ? r.converted : "—"], ["Conversion", conv ? PCT(r.pct) : "—"],
    ...(deals ? [["Won", r.won], ["Won %", PCT(r.wonPct)], ...(value ? [["Won value", MONEY(r.wonValue)]] : [])] as Array<[string, React.ReactNode]> : [])];
  return (
    <Card className="p-4">
      <h2 className="mb-2 text-base font-semibold">{title}</h2>
      <PhoneCards items={rows.map((r) => ({ key: r.key, title: r.key, cells: cells(r) }))} />
      <div className="hidden overflow-x-auto sm:block">
        <Table>
          <TableHeader><TableRow>
            <TableHead scope="col">{label}</TableHead>
            <TableHead scope="col" className="text-right">Leads</TableHead>
            <TableHead scope="col" className="text-right">Deals</TableHead>
            <TableHead scope="col" className="text-right">Conversion</TableHead>
            {deals && <><TableHead scope="col" className="text-right">Won</TableHead><TableHead scope="col" className="text-right" title="Won deals as a share of leads">Won %</TableHead>{value && <TableHead scope="col" className="text-right">Won value</TableHead>}</>}
          </TableRow></TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.key}>
                <TableCell className="max-w-[18rem] break-words" title={r.key}>{r.key}</TableCell>
                <TableCell className="text-right tabular-nums">{r.leads}</TableCell>
                <TableCell className="text-right tabular-nums">{conv ? r.converted : "—"}</TableCell>
                <TableCell className="text-right font-medium tabular-nums">{conv ? PCT(r.pct) : "—"}</TableCell>
                {deals && <><TableCell className="text-right tabular-nums">{r.won}</TableCell><TableCell className="text-right tabular-nums">{PCT(r.wonPct)}</TableCell>{value && <TableCell className="text-right tabular-nums">{MONEY(r.wonValue)}</TableCell>}</>}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </Card>
  );
}

function outcomeBadge(s: { stage: string; outcome: "won" | "lost" | "open" }): React.ReactNode {
  if (NO_DEAL_ROWS.includes(s.stage)) return <span className="text-muted-foreground">—</span>;
  return <Badge tone={s.outcome === "won" ? "ok" : s.outcome === "lost" ? "danger" : "neutral"}>{s.outcome === "won" ? "Won" : s.outcome === "lost" ? "Lost" : "Open"}</Badge>;
}

function Hint({ children }: { children: React.ReactNode }) {
  return <p className="mt-2 text-xs text-muted-foreground">{children}</p>;
}

function Matrix({ title, cols, label, pick, rows, min, hasConv }: {
  title: string; cols: string[]; label: (c: string) => string; pick: (r: RepRow, c: string) => Cell; rows: RepRow[]; min: number; hasConv: boolean;
}) {
  const show = (x: Cell) => x.leads === 0 || !hasConv ? "—" : x.leads < min ? `${x.converted}/${x.leads}` : `${PCT(x.pct)} (${x.converted}/${x.leads})`;
  return (
    <div className="mt-4">
      <h3 className="mb-1 text-sm font-medium">{title}</h3>
      <ul className="grid gap-2 sm:grid-cols-2 lg:hidden">
        {rows.map((r) => (
          <li key={r.rep} className="rounded-md border p-3">
            <div className="mb-2 font-medium">{r.name}</div>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
              {cols.map((c) => <div key={c}><dt className="text-xs text-muted-foreground">{label(c)}</dt><dd className="tabular-nums">{show(pick(r, c))}</dd></div>)}
            </dl>
          </li>
        ))}
      </ul>
      <div className="hidden overflow-x-auto lg:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead scope="col" className="sticky left-0 z-10 whitespace-nowrap bg-card">Rep</TableHead>
              {cols.map((c) => <TableHead key={c} scope="col" className="min-w-[5.5rem] whitespace-nowrap text-right">{label(c)}</TableHead>)}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.rep}>
                <TableCell className="sticky left-0 z-10 whitespace-nowrap bg-card font-medium">{r.name}</TableCell>
                {cols.map((c) => {
                  const x = pick(r, c);
                  const small = x.leads < min;
                  return (
                    <TableCell key={c} className={cn("text-right tabular-nums", small && "text-muted-foreground")}
                      title={small ? `Under ${min} leads: too few to compare` : undefined}>
                      {x.leads === 0 || !hasConv ? "—" : small ? <span className="text-muted-foreground">{x.converted}/{x.leads}</span> : <>{PCT(x.pct)}<span className="block text-xs text-muted-foreground">{x.converted}/{x.leads}</span></>}
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

export function SalesReportPage({ embedded = false }: { embedded?: boolean } = {}) {
  const months = useMemo(monthOptions, []);
  const [month, setMonth] = useState(months[0]!.value);
  const [fresh, setFresh] = useState(false);
  const q = useAsync(() => salesReportApi.get(month, fresh), [month, fresh]);
  const d = q.data;
  // Zoho hides converted leads until the mirror has copied them: with none copied, 0% would be wrong, so say so instead.
  const conv = d?.conversionAvailable !== false;
  // Leads with no owner are a bucket, not a person: never ranked, shown under the tables.
  const people = useMemo(() => (d?.reps ?? []).filter((r) => r.rep !== "unassigned"), [d]);
  const unassigned = d?.reps.find((r) => r.rep === "unassigned");
  // Deal outcomes come from the Deal each converted lead became (copied from Zoho); hidden until the server sends them.
  const hasDeals = conv && !!d?.dealStages?.some((s) => !NO_DEAL_ROWS.includes(s.stage));
  // Zoho may not let Sales OS read Deal amounts: then won value is "not available", never a row of zeros.
  const valueOn = hasDeals && d?.wonValueAvailable !== false;
  const reps = useSort<RepRow>(people, {
    name: (r) => r.name, leads: (r) => r.leads, converted: (r) => r.converted, won: (r) => r.won ?? 0, wonPct: (r) => r.wonPct ?? null, value: (r) => r.wonValue ?? 0, pct: (r) => r.pct, speed: (r) => r.avgMinToFirstCall,
    sla: (r) => r.pctWithinSla, misses: (r) => r.misses,
  });

  return (
    <section aria-labelledby="sales-report-h">
      {embedded ? <div className="mb-4 flex flex-wrap items-center justify-end gap-2">
<Select value={month} onValueChange={(v) => { setFresh(false); setMonth(v); }}>
          <SelectTrigger className="w-44" aria-label="Month"><SelectValue /></SelectTrigger>
          <SelectContent>{months.map((m) => <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>)}</SelectContent>
        </Select>
        <Button variant="outline" size="icon" aria-label="Refresh" disabled={q.loading} onClick={() => { if (fresh) q.reload(); else setFresh(true); }}>
          <RefreshCw className={cn("h-4 w-4", q.loading && "animate-spin")} />
        </Button>
      </div> : <PageHeader id="sales-report-h" title="Sales report">
        <Select value={month} onValueChange={(v) => { setFresh(false); setMonth(v); }}>
          <SelectTrigger className="w-44" aria-label="Month"><SelectValue /></SelectTrigger>
          <SelectContent>{months.map((m) => <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>)}</SelectContent>
        </Select>
        <Button variant="outline" size="icon" aria-label="Refresh" disabled={q.loading} onClick={() => { if (fresh) q.reload(); else setFresh(true); }}>
          <RefreshCw className={cn("h-4 w-4", q.loading && "animate-spin")} />
        </Button>
      </PageHeader>}

      <ErrorBox error={q.error} onRetry={q.reload} />
      {q.loading && !d && <Loading label="Loading report" variant="cards" />}
      {d && (
        <div className={cn("space-y-4", q.loading && "opacity-60")}>
          {d.capped && <p className="text-sm text-warning">Very large month: only the first leads were counted.</p>}
          {!conv && (
            <p className="flex items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm" role="status">
              <AlertTriangle className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />Conversion data not available yet. Converted leads have not been copied from Zoho.
            </p>
          )}
          {d.totalLeads === 0 ? <Empty>No leads created this month.</Empty> : (
            <>
              <Card className="p-4">
                <h2 className="mb-2 text-base font-semibold">Deals by tier</h2>
                {d.tierFlag && (
                  <p className="mb-3 flex items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm" role="status">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />{d.tierFlag}
                  </p>
                )}
                <PhoneCards items={d.tiers.map((t) => ({ key: t.tier, title: <Badge tone={t.tier === "A" ? "danger" : t.tier === "B" ? "warn" : "neutral"}>{TIER_LABEL[t.tier]}</Badge>,
                  cells: [["Leads", t.leads], ["Deals", conv ? t.converted : "—"], ["Conversion", conv ? PCT(t.pct) : "—"], ...(hasDeals ? [["Won", t.won ?? 0], ["Won %", PCT(t.wonPct ?? null)]] as Array<[string, React.ReactNode]> : [])] }))} />
                <div className="hidden overflow-x-auto sm:block">
                  <Table>
                    <TableHeader><TableRow>
                      <TableHead scope="col">Tier</TableHead><TableHead scope="col" className="text-right">Leads</TableHead>
                      <TableHead scope="col" className="text-right">Deals</TableHead><TableHead scope="col" className="text-right">Conversion</TableHead>
                      {hasDeals && <><TableHead scope="col" className="text-right">Won</TableHead><TableHead scope="col" className="text-right" title="Won deals as a share of leads">Won %</TableHead></>}
                    </TableRow></TableHeader>
                    <TableBody>
                      {d.tiers.map((t) => (
                        <TableRow key={t.tier}>
                          <TableCell><Badge tone={t.tier === "A" ? "danger" : t.tier === "B" ? "warn" : "neutral"}>{TIER_LABEL[t.tier]}</Badge></TableCell>
                          <TableCell className="text-right tabular-nums">{t.leads}</TableCell>
                          <TableCell className="text-right tabular-nums">{conv ? t.converted : "—"}</TableCell>
                          <TableCell className="text-right font-medium tabular-nums">{conv ? PCT(t.pct) : "—"}</TableCell>
                          {hasDeals && <><TableCell className="text-right tabular-nums">{t.won ?? 0}</TableCell><TableCell className="text-right font-medium tabular-nums">{PCT(t.wonPct ?? null)}</TableCell></>}
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <Hint>{d.hints.deals}</Hint>
                {d.hints.tiers && <Hint>{d.hints.tiers}</Hint>}
              </Card>

              {!!d.campaigns?.length && <SourceTable title="Campaigns" label="Campaign" rows={d.campaigns} conv={conv} deals={hasDeals} value={valueOn} />}
              {!!d.sources?.length && <SourceTable title="Lead sources" label="Lead source" rows={d.sources} conv={conv} deals={hasDeals} value={valueOn} />}
              {!!d.reasons?.length && (
                <Card className="p-4">
                  <h2 className="mb-2 text-base font-semibold">Why leads were lost</h2>
                  <PhoneCards items={d.reasons.map((r) => ({ key: `${r.kind}|${r.reason}`, title: r.reason, cells: [["Where", <Badge key="k" tone={r.kind === "deal_lost" ? "danger" : "neutral"}>{REASON_KIND[r.kind]}</Badge>], ["Leads", r.leads]] }))} />
                  <div className="hidden overflow-x-auto sm:block">
                    <Table>
                      <TableHeader><TableRow>
                        <TableHead scope="col">Reason in Zoho</TableHead><TableHead scope="col">Where</TableHead><TableHead scope="col" className="text-right">Leads</TableHead>
                      </TableRow></TableHeader>
                      <TableBody>
                        {d.reasons.map((r) => (
                          <TableRow key={`${r.kind}|${r.reason}`}>
                            <TableCell>{r.reason}</TableCell>
                            <TableCell><Badge tone={r.kind === "deal_lost" ? "danger" : "neutral"}>{REASON_KIND[r.kind]}</Badge></TableCell>
                            <TableCell className="text-right tabular-nums">{r.leads}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                  <Hint>From Zoho: Lead Lost Reason, Reason for Conversion Failure, and the lost Deal's Reason for Loss, for leads added this month.</Hint>
                </Card>
              )}

              {conv && !!d.dealStages?.length && (
                <Card className="p-4">
                  <h2 className="mb-2 text-base font-semibold">Deals by stage</h2>
                  <PhoneCards items={d.dealStages.map((s) => ({ key: s.stage, title: s.stage, cells: [["Outcome", outcomeBadge(s)], ["Deals", s.deals], ...(valueOn ? [["Won value", s.outcome === "won" && !NO_DEAL_ROWS.includes(s.stage) ? MONEY(s.value) : "—"]] as Array<[string, React.ReactNode]> : [])] }))} />
                  <div className="hidden overflow-x-auto sm:block">
                    <Table>
                      <TableHeader><TableRow>
                        <TableHead scope="col">Stage in Zoho</TableHead><TableHead scope="col">Outcome</TableHead>
                        <TableHead scope="col" className="text-right">Deals</TableHead>{valueOn && <TableHead scope="col" className="text-right">Won value</TableHead>}
                      </TableRow></TableHeader>
                      <TableBody>
                        {d.dealStages.map((s) => (
                          <TableRow key={s.stage}>
                            <TableCell className="whitespace-nowrap">{s.stage}</TableCell>
                            <TableCell>{outcomeBadge(s)}</TableCell>
                            <TableCell className="text-right tabular-nums">{s.deals}</TableCell>
                            {valueOn && <TableCell className="text-right tabular-nums">{s.outcome === "won" && !NO_DEAL_ROWS.includes(s.stage) ? MONEY(s.value) : "—"}</TableCell>}
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                  {d.dealStages.some((s) => s.stage === "Converted without a Deal") && <Hint>"Converted without a Deal": these leads were converted in Zoho without creating a Deal, so there is no stage or amount to show.</Hint>}
                  {d.dealStages.some((s) => s.stage === "Deal not copied yet" || s.stage === "No deal data") && <Hint>"Deal not copied yet": the Deal exists in Zoho and is copied on the next sync (a few minutes).</Hint>}
                </Card>
              )}

              <Card className="p-4">
                <h2 className="mb-2 text-base font-semibold">Rep ranking</h2>
                {d.allocationEnabled === false && <div className="mb-3"><AllocationOff onRules={() => navigate("/allocation", { tab: "rules" })} /></div>}
                <ul className="grid gap-2 sm:grid-cols-2 lg:hidden">
                  {reps.sorted.map((r) => (
                    <li key={r.rep} className="rounded-md border p-3">
                      <div className="mb-2 flex items-baseline gap-2"><span className="text-sm tabular-nums text-muted-foreground">#{people.indexOf(r) + 1}</span><span className="font-medium">{r.name}</span></div>
                      <dl className="grid grid-cols-3 gap-x-2 gap-y-2 text-sm">
                        {([["Leads", String(r.leads)], ["Deals", conv ? String(r.converted) : "—"], ["Conversion", conv ? PCT(r.pct) : "—"], ...(hasDeals ? [["Won", String(r.won ?? 0)], ["Won %", PCT(r.wonPct ?? null)], ...(valueOn ? [["Won value", MONEY(r.wonValue ?? 0)]] as const : [])] as const : []), ["To first call", MIN(r.avgMinToFirstCall)], ["In time", PCT(r.pctWithinSla)], ["Missed", r.assigned || r.misses ? String(r.misses) : "—"]] as const).map(([k, v]) => (
                          <div key={k}><dt className="text-xs text-muted-foreground">{k}</dt><dd className="tabular-nums">{v}</dd></div>
                        ))}
                      </dl>
                    </li>
                  ))}
                </ul>
                <div className="hidden overflow-x-auto lg:block">
                  <Table>
                    <TableHeader><TableRow>
                      <TableHead scope="col" className="w-8">#</TableHead>
                      <SortHead label="Rep" k="name" sort={reps.sort} onSort={reps.toggle} />
                      <SortHead label="Leads" k="leads" sort={reps.sort} onSort={reps.toggle} align="right" className="text-right" />
                      <SortHead label="Deals" k="converted" sort={reps.sort} onSort={reps.toggle} align="right" className="text-right" />
                      <SortHead label="Conversion" k="pct" sort={reps.sort} onSort={reps.toggle} align="right" className="text-right" />
                      {hasDeals && <SortHead label="Won" k="won" sort={reps.sort} onSort={reps.toggle} align="right" className="text-right" title="Deals that reached Project In Progress or later" />}
                      {hasDeals && <SortHead label="Won %" k="wonPct" sort={reps.sort} onSort={reps.toggle} align="right" className="whitespace-nowrap text-right" title="Won deals as a share of leads" />}
                      {valueOn && <SortHead label="Won value" k="value" sort={reps.sort} onSort={reps.toggle} align="right" className="text-right" title="Sum of won Deal amounts (placeholders of 1 or less left out)" />}
                      <SortHead label="To first call" k="speed" sort={reps.sort} onSort={reps.toggle} align="right" className="text-right" title="Average time from assigned to first call" />
                      <SortHead label="In time" k="sla" sort={reps.sort} onSort={reps.toggle} align="right" className="text-right" title="Called within the tier timer" />
                      <SortHead label="Missed" k="misses" sort={reps.sort} onSort={reps.toggle} align="right" className="text-right" title="Timer ran out and the lead moved on" />
                    </TableRow></TableHeader>
                    <TableBody>
                      {reps.sorted.map((r) => (
                        <TableRow key={r.rep}>
                          <TableCell className="text-muted-foreground tabular-nums">{people.indexOf(r) + 1}</TableCell>
                          <TableCell className="whitespace-nowrap font-medium">{r.name}</TableCell>
                          <TableCell className="text-right tabular-nums">{r.leads}</TableCell>
                          <TableCell className="text-right tabular-nums">{conv ? r.converted : "—"}</TableCell>
                          <TableCell className="text-right font-medium tabular-nums">{conv ? PCT(r.pct) : "—"}</TableCell>
                          {hasDeals && <TableCell className="text-right tabular-nums">{r.won ?? 0}</TableCell>}
                          {hasDeals && <TableCell className="text-right font-medium tabular-nums">{PCT(r.wonPct ?? null)}</TableCell>}
                          {valueOn && <TableCell className="text-right tabular-nums">{MONEY(r.wonValue ?? 0)}</TableCell>}
                          <TableCell className="text-right tabular-nums">{MIN(r.avgMinToFirstCall)}</TableCell>
                          <TableCell className="text-right tabular-nums">{PCT(r.pctWithinSla)}</TableCell>
                          <TableCell className="text-right tabular-nums">{r.assigned || r.misses ? r.misses : "—"}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <Hint>{conv ? `Ranked by conversion, then speed; people with fewer than ${d.minLeads} leads come last (too few to compare).` : "Ranked by speed until conversion data is available."} {d.hints.calls}</Hint>
                {unassigned && unassigned.leads > 0 && <Hint>Not ranked: {unassigned.leads} lead{unassigned.leads === 1 ? "" : "s"} with no owner{conv && unassigned.converted ? `, ${unassigned.converted} deal${unassigned.converted === 1 ? "" : "s"}` : ""}.</Hint>}
              </Card>

              <Card className="p-4">
                <h2 className="mb-1 text-base font-semibold">Skill matrix</h2>
                <p className="text-sm text-muted-foreground">Conversion per rep. Use it to update the allocation rows each month. Cells under {d.minLeads} leads show only the count.</p>
                <Matrix title="By tier" cols={TIER_COLS} label={(c) => TIER_LABEL[c as TierKey]} pick={(r, c) => r.byTier[c as TierKey]} rows={people} min={d.minLeads} hasConv={conv} />
                <Matrix title="By service" cols={[...SERVICES]} label={(c) => SERVICE_LABEL[c as ServiceKey]} pick={(r, c) => r.byService[c as ServiceKey]} rows={people} min={d.minLeads} hasConv={conv} />
              </Card>
            </>
          )}
        </div>
      )}
    </section>
  );
}

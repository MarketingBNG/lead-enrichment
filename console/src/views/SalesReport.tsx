"use client";
import { useDepartment } from "../department";
/** Sales report (managers): conversion by tier, rep ranking and a skill matrix for one month (India time). */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, Loader2, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { salesReportApi, SERVICES, SERVICE_LABEL, type Cell, type RepRow, type SourceRow, type SpendKind, type SpendTotal, type ServiceKey, type TierKey } from "../sales-report";
import { AllocationOff } from "./Allocation";
import { navigate } from "../router";
import { Badge, Empty, ErrorBox, Loading, PageHeader, toastError, useAsync } from "../ui";
import { Input } from "@/components/ui/input";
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
            {it.cells.map(([k, val]) => <div key={k} className="has-[form]:col-span-3"><dt className="text-xs text-muted-foreground">{k}</dt><dd className="tabular-nums">{val}</dd></div>)}
          </dl>
        </li>
      ))}
    </ul>
  );
}

/** Costs need a number to divide by: shown with two decimals under 100 (a cost per lead of 12.5), whole numbers above. */
const COST = (n: number | null | undefined) => (n === null || n === undefined ? "—" : n < 100 ? n.toLocaleString(undefined, { maximumFractionDigits: 2 }) : MONEY(n));
const PLAIN_AMOUNT = /^\d+(\.\d+)?$/, WESTERN_AMOUNT = /^\d{1,3}(,\d{3})+(\.\d+)?$/, INDIAN_AMOUNT = /^\d{1,2}(,\d{2})*,\d{3}(\.\d+)?$/;
/** A typed amount: digits and an optional decimal part, with commas only as thousands separators (1,200 or 1,00,000). Anything else ("12,5", "1e5") is not a number. */
export function parseAmount(text: string): number | null {
  const t = text.trim();
  if (!PLAIN_AMOUNT.test(t) && !WESTERN_AMOUNT.test(t) && !INDIAN_AMOUNT.test(t)) return null;
  const n = Number(t.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}
const AMOUNT_HELP = "Type a number, for example 12000 or 1,20,000";
const spendKeyOf = (month: string, key: string) => `${month}|${key}`;

/** One row's ad spend: the amount (click to change) or "Add". Typed by a manager; the same currency as the deal amounts. */
function SpendCell({ row, kind, month, onSaved }: { row: SourceRow; kind: SpendKind; month: string; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  // After Save, Cancel or Escape, the keyboard lands back on the amount instead of falling to the top of the page.
  useEffect(() => { if (!editing && refocus.current) { refocus.current = false; trigger.current?.focus(); } }, [editing]);
  if (row.other) return <span className="text-muted-foreground" title="A total of the other rows: type spend on a single row, or use Add spend for another row">—</span>;
  const has = row.spend !== null && row.spend !== undefined;
  const close = () => { refocus.current = true; setEditing(false); };
  const save = async (amount: number | null) => {
    setBusy(true);
    try { await salesReportApi.setSpend({ month, kind, key: row.key, amount }); close(); onSaved(); }
    catch (e) { toastError(e, "Could not save the spend"); }
    finally { setBusy(false); }
  };
  const parsed = parseAmount(text);
  const bad = text.trim() !== "" && parsed === null;
  if (!editing) {
    // On a phone every button is 44px tall (globals.css); tap-auto keeps this one text-sized and a larger invisible area keeps it easy to hit.
    return (
      <button ref={trigger} type="button" className="tap-auto relative -ml-1 inline-flex h-5 items-center gap-1 rounded px-1 text-sm after:absolute after:inset-x-0 after:-inset-y-3 after:content-[''] sm:after:-inset-y-1.5 hover:bg-muted focus-visible:outline focus-visible:outline-2 sm:ml-0 sm:-mr-1"
        aria-label={has ? `Change the spend for ${row.key}` : `Add the spend for ${row.key}`} onClick={() => { setText(has ? String(row.spend) : ""); setEditing(true); }}>
        {has ? <span className="tabular-nums">{MONEY(row.spend!)}</span> : <span className="text-muted-foreground">Add spend</span>}
        <Pencil className="h-3 w-3 text-muted-foreground" aria-hidden />
      </button>
    );
  }
  return (
    <form className="inline-flex items-center gap-1" onSubmit={(e) => { e.preventDefault(); if (parsed !== null && !busy) void save(parsed); }}
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } }}>
      <Input autoFocus inputMode="decimal" className="h-8 w-24 text-right aria-[invalid=true]:border-destructive" aria-label={`Spend for ${row.key} in ${month}`} aria-invalid={bad} title={bad ? AMOUNT_HELP : undefined}
        value={text} onChange={(e) => setText(e.target.value)} />
      <Button type="submit" size="icon" variant="outline" className="h-8 w-8" aria-label="Save" title="Save" disabled={busy || parsed === null}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}</Button>
      <Button type="button" size="icon" variant="ghost" className="h-8 w-8" aria-label="Cancel" title="Cancel" disabled={busy} onClick={close}><X className="h-4 w-4" /></Button>
      {has && <Button type="button" size="icon" variant="ghost" className="h-8 w-8 text-destructive" aria-label="Clear the spend" title="Clear the spend" disabled={busy} onClick={() => void save(null)}><Trash2 className="h-4 w-4" /></Button>}
    </form>
  );
}

/** Spend for a row that is not on screen: one folded into "Other" (a long table shows only the top 15), or a campaign with no leads this month. */
function AddSpendRow({ kind, noun, month, names, onSaved }: { kind: SpendKind; noun: string; month: string; names: string[]; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const listId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => { if (!open && refocus.current) { refocus.current = false; trigger.current?.focus(); } }, [open]);
  const close = () => { refocus.current = true; setOpen(false); };
  const parsed = parseAmount(text);
  const bad = text.trim() !== "" && parsed === null;
  // A name typed in another letter case lands on the row that already exists instead of making a second one with no leads.
  const key = names.find((n) => n.toLowerCase() === name.trim().toLowerCase()) ?? name.trim();
  const save = async () => {
    if (!key || parsed === null) return;
    setBusy(true);
    try { await salesReportApi.setSpend({ month, kind, key, amount: parsed }); setOpen(false); setName(""); setText(""); refocus.current = true; onSaved(); }
    catch (e) { toastError(e, "Could not save the spend"); }
    finally { setBusy(false); }
  };
  if (!open) {
    return <Button ref={trigger} type="button" variant="ghost" size="sm" className="mt-1 text-muted-foreground" onClick={() => setOpen(true)}><Plus className="mr-1 h-4 w-4" aria-hidden />Add spend for another {noun}</Button>;
  }
  return (
    <form className="mt-2 flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (!busy) void save(); }} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } }}>
      <Input autoFocus list={listId} className="h-8 w-full sm:w-64" placeholder={`Name of the ${noun}`} aria-label={`Name of the ${noun}`} value={name} onChange={(e) => setName(e.target.value)} />
      <datalist id={listId}>{names.map((n) => <option key={n} value={n} />)}</datalist>
      <Input inputMode="decimal" className="h-8 w-28 text-right aria-[invalid=true]:border-destructive" placeholder="Spend" aria-label={`Spend for the ${noun} in ${month}`} aria-invalid={bad} title={bad ? AMOUNT_HELP : undefined} value={text} onChange={(e) => setText(e.target.value)} />
      <Button type="submit" size="icon" variant="outline" className="h-8 w-8" aria-label="Save" title="Save" disabled={busy || !key || parsed === null}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}</Button>
      <Button type="button" size="icon" variant="ghost" className="h-8 w-8" aria-label="Cancel" title="Cancel" disabled={busy} onClick={close}><X className="h-4 w-4" /></Button>
    </form>
  );
}

/** Leads, deals, conversion and won numbers per campaign, lead source or UTM source / medium, with the ad spend a manager types and what it buys. */
function SourceTable({ title, label, kind, month, rows, more, total, conv, deals, value, onSaved }: {
  title: string; label: string; kind: SpendKind; month: string; rows: SourceRow[]; more: string[]; total?: SpendTotal; conv: boolean; deals: boolean; value: boolean; onSaved: () => void;
}) {
  const costs = rows.some((r) => (r.spend ?? 0) > 0);
  const cells = (r: SourceRow): Array<[string, React.ReactNode]> => [["Leads", r.leads], ["Deals", conv ? r.converted : "—"], ["Conversion", conv ? PCT(r.pct) : "—"],
    ...(deals ? [["Won", r.won], ["Won %", PCT(r.wonPct)], ...(value ? [["Won value", MONEY(r.wonValue)]] : [])] as Array<[string, React.ReactNode]> : []),
    ["Spend", <SpendCell key={spendKeyOf(month, r.key)} row={r} kind={kind} month={month} onSaved={onSaved} />],
    ...(costs ? [["Cost per lead", COST(r.costPerLead)], ...(conv ? [["Cost per deal", COST(r.costPerDeal)]] : []), ...(deals ? [["Cost per won deal", COST(r.costPerWon)]] : []), ...(value ? [["Return", r.returnX == null ? "—" : `${r.returnX}×`]] : [])] as Array<[string, React.ReactNode]> : [])];
  return (
    <Card className="p-4">
      <h2 className="mb-2 text-lg font-semibold">{title}</h2>
      <PhoneCards items={rows.map((r) => ({ key: r.key, title: r.key, cells: cells(r) }))} />
      <div className="hidden overflow-x-auto sm:block">
        <Table>
          <TableHeader><TableRow>
            <TableHead scope="col">{label}</TableHead>
            <TableHead scope="col" className="text-right">Leads</TableHead>
            <TableHead scope="col" className="text-right">Deals</TableHead>
            <TableHead scope="col" className="text-right">Conversion</TableHead>
            {deals && <><TableHead scope="col" className="text-right">Won</TableHead><TableHead scope="col" className="text-right" title="Won deals as a share of leads">Won %</TableHead>{value && <TableHead scope="col" className="text-right">Won value</TableHead>}</>}
            <TableHead scope="col" className="text-right" title="Ad spend this month, typed by hand, in the same currency as the deal amounts">Spend</TableHead>
            {costs && <><TableHead scope="col" className="text-right">Cost per lead</TableHead>{conv && <TableHead scope="col" className="text-right">Cost per deal</TableHead>}{deals && <TableHead scope="col" className="text-right">Cost per won deal</TableHead>}{value && <TableHead scope="col" className="text-right" title="Won value divided by spend">Return</TableHead>}</>}
          </TableRow></TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.key}>
                <TableCell className="max-w-[18rem] break-words" title={r.key}>{r.key}</TableCell>
                <TableCell className="text-right tabular-nums">{r.leads}</TableCell>
                <TableCell className="text-right tabular-nums">{conv ? r.converted : "—"}</TableCell>
                <TableCell className="text-right font-medium tabular-nums">{conv ? PCT(r.pct) : "—"}</TableCell>
                {deals && <><TableCell className="text-right tabular-nums">{r.won}</TableCell><TableCell className="text-right tabular-nums">{PCT(r.wonPct)}</TableCell>{value && <TableCell className="text-right tabular-nums">{MONEY(r.wonValue)}</TableCell>}</>}
                <TableCell className="text-right"><SpendCell key={spendKeyOf(month, r.key)} row={r} kind={kind} month={month} onSaved={onSaved} /></TableCell>
                {costs && <><TableCell className="text-right tabular-nums">{COST(r.costPerLead)}</TableCell>{conv && <TableCell className="text-right tabular-nums">{COST(r.costPerDeal)}</TableCell>}{deals && <TableCell className="text-right tabular-nums">{COST(r.costPerWon)}</TableCell>}{value && <TableCell className="text-right tabular-nums">{r.returnX == null ? "—" : `${r.returnX}×`}</TableCell>}</>}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {total && total.rows > 0 && (
        <p className="mt-2 text-sm">
          <span className="font-medium">Spend entered: {MONEY(total.spend)}</span> on {total.rows} {total.rows === 1 ? "row" : "rows"}, which brought {total.leads} leads
          {conv ? `, ${total.converted} deals` : ""}{deals ? ` and ${total.won} won` : ""}.
          {total.costPerLead !== null && <> Cost per lead {COST(total.costPerLead)}{conv && total.costPerDeal !== null ? `, per deal ${COST(total.costPerDeal)}` : ""}{deals && total.costPerWon !== null ? `, per won ${COST(total.costPerWon)}` : ""}.</>}
        </p>
      )}
      <AddSpendRow kind={kind} noun={label.toLowerCase()} month={month} names={[...rows.filter((r) => !r.other).map((r) => r.key), ...more]} onSaved={onSaved} />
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
  // Refresh asks the server for a fresh read once; a spend save or a month change reads the (cached) report again without forcing a full rebuild.
  const freshOnce = useRef(false);
  const dept = useDepartment();
  const q = useAsync(() => { const f = freshOnce.current; freshOnce.current = false; return salesReportApi.get(month, f); }, [month, dept]);
  const refreshNow = () => { freshOnce.current = true; q.reload(); };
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
<Select value={month} onValueChange={setMonth}>
          <SelectTrigger className="w-44" aria-label="Month"><SelectValue /></SelectTrigger>
          <SelectContent>{months.map((m) => <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>)}</SelectContent>
        </Select>
        <Button variant="outline" size="icon" aria-label="Refresh" disabled={q.loading} onClick={refreshNow}>
          <RefreshCw className={cn("h-4 w-4", q.loading && "animate-spin")} />
        </Button>
      </div> : <PageHeader id="sales-report-h" title="Sales report">
        <Select value={month} onValueChange={setMonth}>
          <SelectTrigger className="w-44" aria-label="Month"><SelectValue /></SelectTrigger>
          <SelectContent>{months.map((m) => <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>)}</SelectContent>
        </Select>
        <Button variant="outline" size="icon" aria-label="Refresh" disabled={q.loading} onClick={refreshNow}>
          <RefreshCw className={cn("h-4 w-4", q.loading && "animate-spin")} />
        </Button>
      </PageHeader>}

      <ErrorBox error={q.error} onRetry={q.reload} />
      {q.loading && !d && <Loading label="Loading report" variant="cards" />}
      {d && (
        <div className={cn("space-y-4", q.loading && "opacity-60")}>
          {d.capped && <p className="text-sm text-warning">Too many leads this month: these numbers cover only the first ones.</p>}
          {!conv && (
            <p className="flex items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm" role="status">
              <AlertTriangle className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />Conversion data not available yet. Converted leads have not been copied from Zoho.
            </p>
          )}
          {d.totalLeads === 0 ? <Empty>No leads created this month.</Empty> : (
            <>
              <Card className="p-4">
                <h2 className="mb-2 text-lg font-semibold">Deals by tier</h2>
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

              {!!d.campaigns?.length && <SourceTable title="Campaigns" label="Campaign" kind="campaign" month={d.month} rows={d.campaigns} more={d.spend?.more?.campaign ?? []} total={d.spend?.totals.campaign} conv={conv} deals={hasDeals} value={valueOn} onSaved={q.refresh} />}
              {!!d.sources?.length && <SourceTable title="Lead sources" label="Lead source" kind="source" month={d.month} rows={d.sources} more={d.spend?.more?.source ?? []} total={d.spend?.totals.source} conv={conv} deals={hasDeals} value={valueOn} onSaved={q.refresh} />}
              {!!d.utm?.length && <SourceTable title="UTM source / medium" label="UTM source / medium" kind="utm" month={d.month} rows={d.utm} more={d.spend?.more?.utm ?? []} total={d.spend?.totals.utm} conv={conv} deals={hasDeals} value={valueOn} onSaved={q.refresh} />}
              {!!(d.campaigns?.length || d.sources?.length) && <Hint>Ad spend is typed by hand for this month, in the same currency as the deal amounts. Type it on a campaign, a lead source or a UTM row (Add spend for another row reaches the ones not listed); the three tables are separate, so enter each amount in one table only. A spend of 0 means no paid spend and is left out of the totals. Cost per deal counts converted leads; return is won value divided by spend.</Hint>}
              {!!d.reasons?.length && (
                <Card className="p-4">
                  <h2 className="mb-2 text-lg font-semibold">Why leads were lost</h2>
                  <PhoneCards items={d.reasons.map((r) => ({ key: `${r.kind}|${r.reason}`, title: r.reason, cells: [["What happened", <Badge key="k" tone={r.kind === "deal_lost" ? "danger" : "neutral"}>{REASON_KIND[r.kind]}</Badge>], ["Leads", r.leads]] }))} />
                  <div className="hidden overflow-x-auto sm:block">
                    <Table>
                      <TableHeader><TableRow>
                        <TableHead scope="col">Reason in Zoho</TableHead><TableHead scope="col">What happened</TableHead><TableHead scope="col" className="text-right">Leads</TableHead>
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
                  <h2 className="mb-2 text-lg font-semibold">Deals by stage</h2>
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
                <h2 className="mb-2 text-lg font-semibold">Rep ranking</h2>
                {d.department && <p className="mb-2 text-xs text-muted-foreground">Only people in {d.department.name}. Tiers, campaigns, sources and deals above are for all departments.</p>}
                {d.allocationEnabled === false && <div className="mb-3"><AllocationOff onRules={() => navigate("/allocation", { tab: "rules" })} /></div>}
                <ul className="grid gap-2 sm:grid-cols-2 lg:hidden">
                  {reps.sorted.map((r) => (
                    <li key={r.rep} className="rounded-md border p-3">
                      <div className="mb-2 flex items-center gap-2"><RankBadge n={people.indexOf(r) + 1} /><Initials name={r.name} /><span className="font-semibold">{r.name}</span></div>
                      <dl className="grid grid-cols-3 gap-x-2 gap-y-2 text-sm">
                        {([["Leads", String(r.leads)], ["Deals", conv ? String(r.converted) : "—"], ["Conversion", conv ? PCT(r.pct) : "—"], ...(hasDeals ? [["Won", String(r.won ?? 0)], ["Won %", PCT(r.wonPct ?? null)], ...(valueOn ? [["Won value", MONEY(r.wonValue ?? 0)]] as const : [])] as const : []), ["To first call", MIN(r.avgMinToFirstCall)], ["Called in time", PCT(r.pctWithinSla)], ["Missed", r.assigned || r.misses ? String(r.misses) : "—"]] as const).map(([k, v]) => (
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
                      <SortHead label="Called in time" k="sla" sort={reps.sort} onSort={reps.toggle} align="right" className="text-right" title="Called within the tier timer" />
                      <SortHead label="Missed" k="misses" sort={reps.sort} onSort={reps.toggle} align="right" className="text-right" title="Timer ran out and the lead moved on" />
                    </TableRow></TableHeader>
                    <TableBody>
                      {reps.sorted.map((r) => (
                        <TableRow key={r.rep}>
                          <TableCell><RankBadge n={people.indexOf(r) + 1} /></TableCell>
                          <TableCell className="whitespace-nowrap font-semibold"><span className="inline-flex items-center gap-2"><Initials name={r.name} />{r.name}</span></TableCell>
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
                <h2 className="mb-1 text-lg font-semibold">Skill matrix</h2>
                <p className="text-sm text-muted-foreground">Conversion per rep. Use it to update the allocation rows each month. Cells under {d.minLeads} leads show converted / total (for example 3/10) instead of a percentage.</p>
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

/** Rank number; the top three get a coloured circle. */
function RankBadge({ n }: { n: number }) {
  const tone = n === 1 ? "bg-amber-400/20 text-amber-700 dark:text-amber-300" : n === 2 ? "bg-slate-400/20 text-slate-700 dark:text-slate-300" : n === 3 ? "bg-orange-400/20 text-orange-700 dark:text-orange-300" : "text-muted-foreground";
  return <span className={`inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold tabular-nums ${tone}`}>{n}</span>;
}
/** A person's initials in a small circle. */
function Initials({ name }: { name: string }) {
  return <span aria-hidden="true" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[11px] font-semibold text-primary">{name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("")}</span>;
}

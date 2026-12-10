import { useEffect, useMemo, useState } from "react";
import { Loader2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { request } from "../api";
import { Badge, ErrorBox, Loading, toastError, toastOk, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

/** GET /api/admin/spending (service/src/services/spending.ts). */
type App = "sales_os" | "uic";
interface SpendLine { vendor: string; feature: string; kind: "usage" | "plan"; units: number | null; unit: string | null; usd: number | null; estimated: boolean }
interface AppSpend { app: App; month: string; updatedAt: string; lines: SpendLine[] }
interface FixedCost { id: string; vendor: string; label: string; usdPerMonth: number; app: App | "both"; from: string; to: string | null }
type UicSpend = { status: "ok"; spend: AppSpend } | { status: "off" | "error"; message: string };
interface SpendingView {
  month: string; current: boolean; salesOs: AppSpend; uic: UicSpend; aiLogSince: string | null; fixed: FixedCost[]; fixedThisMonth: FixedCost[];
  totals: { usage: { sales_os: number; uic: number | null }; fixed: number; total: number; complete: boolean };
}

const APP_LABEL: Record<App | "both", string> = { sales_os: "Sales OS", uic: "UIC dialer", both: "Both" };
const VENDOR: Record<string, string> = {
  anthropic: "Claude (Anthropic)", gemini: "Gemini (Google)", apollo: "Apollo", clay: "Clay", pdl: "People Data Labs", fireflies: "Fireflies",
  zoho: "Zoho", coolify: "Server", server: "Server",
};
const FEATURE: Record<string, string> = {
  lead_research: "Lead research", lead_research_batch: "Batch research", lead_research_fill_in: "Batch research (fill-in)", lead_factcheck: "Fact check",
  lead_factcheck_strong: "Fact check (strong)", lead_job_check: "Job check", lead_fresh_news: "Latest news", brief: "Pre-call brief",
  outreach_draft: "Outreach draft", discovery_extraction: "Call notes", site_image_text: "Website image text", enrichment: "Contact details",
  title_lookup: "Job title lookup", translation: "Translation", summary: "Call summary", score: "Call score", next_call_plan: "Next call plan",
  transcription: "Transcription",
};
const words = (s: string) => { const t = s.replace(/[_-]+/g, " ").trim(); return t ? t[0]!.toUpperCase() + t.slice(1) : s; };
const vendorName = (v: string) => VENDOR[v.toLowerCase()] ?? words(v);
const featureName = (f: string) => FEATURE[f] ?? words(f);
const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const units = (l: SpendLine) => (l.units === null ? "—" : `${l.units.toLocaleString("en-US")}${l.unit ? ` ${l.unit}` : ""}`);

/** yyyy-mm for the last 13 months, newest first (UTC, like the server). */
function months(now = new Date()): string[] {
  return Array.from({ length: 14 }, (_, i) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
}
const monthLabel = (m: string) => new Date(`${m}-15T00:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="min-w-0 rounded-md border bg-muted/30 p-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-xl font-semibold tabular-nums">{value}</div>
      {note ? <div className="mt-0.5 break-words text-xs text-muted-foreground">{note}</div> : null}
    </div>
  );
}

interface Row { key: string; app: App | "both"; vendor: string; what: string; use: string; usd: number | null; note?: string }

/** Admin: what Sales OS and the UIC dialer cost in a month. Figures only: nothing here pauses or limits anything. */
export function SpendingPage() {
  const list = useMemo(() => months(), []);
  const [month, setMonth] = useState(list[0]!);
  const q = useAsync(() => request<SpendingView>("GET", `/sapi/admin/spending?month=${month}`), [month]);
  // Another month is loading: show nothing rather than the last month's figures under the new month's name.
  const v = q.data && q.data.month === month ? q.data : undefined;
  /** The saved bills, kept while another month loads or a read fails, so the bills editor (and anything typed in it) stays. */
  const [fixed, setFixed] = useState<FixedCost[] | null>(null);
  useEffect(() => { if (q.data) setFixed(q.data.fixed); }, [q.data]);

  const rows: Row[] = useMemo(() => {
    if (!v) return [];
    const usage = (a: AppSpend): Row[] => a.lines.map((l, i) => ({
      key: `${a.app}:${i}`, app: a.app, vendor: vendorName(l.vendor), what: featureName(l.feature), use: units(l), usd: l.usd,
      note: l.usd === null ? "In the plan" : undefined,
    }));
    const fixed: Row[] = v.fixedThisMonth.map((c) => ({
      key: `fixed:${c.id}`, app: c.app, vendor: vendorName(c.vendor), what: c.label || "Monthly bill", use: "Monthly bill", usd: c.usdPerMonth,
    }));
    return [...usage(v.salesOs), ...(v.uic.status === "ok" ? usage(v.uic.spend) : []), ...fixed]
      .sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1) || a.vendor.localeCompare(b.vendor));
  }, [v]);

  return (
    <section aria-labelledby="spending-h" className="mb-8">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <h2 id="spending-h" className="text-lg font-semibold tracking-tight">Spending</h2>
        <div className="ml-auto flex items-center gap-2">
          <Select value={month} onValueChange={setMonth}>
            <SelectTrigger aria-label="Month" className="w-44"><SelectValue /></SelectTrigger>
            <SelectContent>{list.map((m) => <SelectItem key={m} value={m}>{monthLabel(m)}</SelectItem>)}</SelectContent>
          </Select>
          <Button variant="ghost" size="sm" disabled={q.loading} onClick={q.reload} aria-label="Refresh spending">
            <RefreshCw className={q.loading ? "animate-spin" : ""} /> <span className="hidden sm:inline">Refresh</span>
          </Button>
        </div>
      </div>
      <p className="mb-4 text-sm text-muted-foreground">
        What Sales OS and the UIC dialer cost this month: AI use, credits and the monthly bills below. AI dollars are estimates at list
        prices, so the invoice can differ a little. This page only shows figures; it never stops anything.
      </p>
      <ErrorBox error={q.error} onRetry={q.reload} />
      {q.error ? null : !v ? <Loading label="Loading spending" rows={3} /> : (
        <Card className="grid grid-cols-[minmax(0,1fr)] gap-4 p-4 sm:p-6">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label={v.current ? "Total so far" : "Total"} value={usd(v.totals.total)} note={v.totals.complete ? undefined : "Without the UIC dialer's use"} />
            <Stat label="Sales OS use" value={usd(v.totals.usage.sales_os)} />
            <Stat label="UIC dialer use" value={v.totals.usage.uic === null ? "—" : usd(v.totals.usage.uic)} note={v.totals.usage.uic === null ? "Not read" : undefined} />
            <Stat label="Monthly bills" value={usd(v.totals.fixed)} note={`${v.fixedThisMonth.length} bill${v.fixedThisMonth.length === 1 ? "" : "s"}`} />
          </div>
          {v.uic.status !== "ok" && (
            <p role="status" className="flex flex-wrap items-start gap-2 text-sm">
              <Badge tone={v.uic.status === "off" ? "neutral" : "warn"}>{v.uic.status === "off" ? "UIC not connected" : "UIC not read"}</Badge>
              <span className="min-w-0 break-words">{v.uic.message}</span>
            </p>
          )}
          {v.aiLogSince && (
            <p className="text-xs text-muted-foreground">
              AI use before {new Date(v.aiLogSince).toLocaleDateString("en-US", { month: "short", day: "numeric" })} counts lead research only (the full AI log started then).
            </p>
          )}
          {rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nothing spent in {monthLabel(v.month)} yet.</p>
          ) : (
            <Table className="max-sm:block max-sm:[&_tbody]:block max-sm:[&_thead]:hidden">
              <TableHeader><TableRow>
                <TableHead scope="col">Service</TableHead><TableHead scope="col">For</TableHead>
                <TableHead scope="col" className="hidden md:table-cell">App</TableHead>
                <TableHead scope="col" className="text-right">Use</TableHead><TableHead scope="col" className="text-right">Cost</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={r.key} className="[&>td]:align-middle max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-x-3 max-sm:gap-y-0.5 max-sm:p-3">
                    <TableCell className="min-w-0 font-medium break-words max-sm:p-0">{r.vendor}</TableCell>
                    <TableCell className="min-w-0 break-words max-sm:col-start-1 max-sm:row-start-2 max-sm:p-0 max-sm:text-xs max-sm:text-muted-foreground">
                      {r.what}<span className="md:hidden"> · {APP_LABEL[r.app]}</span>
                    </TableCell>
                    <TableCell className="hidden md:table-cell">{APP_LABEL[r.app]}</TableCell>
                    <TableCell className="whitespace-nowrap text-right tabular-nums max-sm:col-start-2 max-sm:row-start-2 max-sm:p-0 max-sm:text-xs max-sm:text-muted-foreground">{r.use}</TableCell>
                    <TableCell className="whitespace-nowrap text-right tabular-nums max-sm:col-start-2 max-sm:row-start-1 max-sm:p-0">
                      {r.usd === null ? <span className="text-muted-foreground">{r.note}</span> : usd(r.usd)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Card>
      )}
      {fixed && (
        <Card className="mt-4 p-4 sm:p-6">
          <FixedBills saved={fixed} onSaved={(f) => { setFixed(f); q.reload(); }} />
        </Card>
      )}
    </section>
  );
}

const newId = () => `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const thisMonth = () => new Date().toISOString().slice(0, 7);
interface Draft { id: string; vendor: string; label: string; usd: string; app: App | "both"; from: string; to: string }
const toDraft = (c: FixedCost): Draft => ({ id: c.id, vendor: c.vendor, label: c.label, usd: String(c.usdPerMonth), app: c.app, from: c.from, to: c.to ?? "" });
/** A draft as the server will store it (trimmed, cents), so "10.50" and "Zoho " match what was saved. */
const toCost = (d: Draft): FixedCost => ({ id: d.id, vendor: d.vendor.trim(), label: d.label.trim(), usdPerMonth: Math.round(Number(d.usd) * 100) / 100, app: d.app, from: d.from, to: d.to || null });
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function problemOf(d: Draft): string | null {
  if (!d.vendor.trim()) return "Name the service";
  const n = Number(d.usd);
  if (!d.usd.trim() || !Number.isFinite(n) || n < 0) return "Type the monthly cost in dollars";
  if (n > 1_000_000) return "The monthly cost can be at most $1,000,000";
  if (!MONTH_RE.test(d.from)) return "First month must look like 2026-12";
  if (d.to && !MONTH_RE.test(d.to)) return "Last month must look like 2027-03, or be empty";
  if (d.to && d.to < d.from) return "The last month is before the first month";
  return null;
}

/** The fixed monthly bills (Zoho seats, server, Fireflies plan, ...), typed in here once for both apps. */
function FixedBills({ saved, onSaved }: { saved: FixedCost[]; onSaved: (fixed: FixedCost[]) => void }) {
  const [rows, setRows] = useState<Draft[]>(() => saved.map(toDraft));
  const [busy, setBusy] = useState(false);
  /** Problems show once Save was pressed, not while a new bill is still empty. */
  const [tried, setTried] = useState(false);
  // A new saved list (another admin's save, read again) replaces the drafts only when nothing unsaved was typed.
  const savedKey = JSON.stringify(saved);
  const [base, setBase] = useState(savedKey);
  useEffect(() => {
    if (savedKey === base) return;
    setRows((cur) => (JSON.stringify(cur.map(toCost)) === base ? saved.map(toDraft) : cur));
    setBase(savedKey);
  }, [savedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = JSON.stringify(rows.map(toCost)) !== savedKey;
  const problems = rows.map(problemOf);
  const set = (i: number, patch: Partial<Draft>) => setRows((r) => r.map((d, j) => (j === i ? { ...d, ...patch } : d)));

  const save = async () => {
    if (problems.some(Boolean)) { setTried(true); return; }
    setBusy(true);
    try {
      const res = await request<{ fixed: FixedCost[] }>("PUT", "/sapi/admin/spending/fixed", { costs: rows.map(toCost) });
      toastOk("Monthly bills saved");
      setTried(false);
      setRows(res.fixed.map(toDraft));
      setBase(JSON.stringify(res.fixed));
      onSaved(res.fixed);
    } catch (e) { toastError(e, "Could not save the monthly bills"); }
    finally { setBusy(false); }
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <div>
        <h3 className="text-base font-semibold">Monthly bills</h3>
        <p className="text-sm text-muted-foreground">
          Plans paid every month whatever the use, such as Zoho seats, the server, the Fireflies plan or the Clay plan. Type each one once here, for
          both apps. Leave the last month empty while it is still paid.
        </p>
      </div>
      {rows.length === 0 && <p className="text-sm text-muted-foreground">No monthly bills yet.</p>}
      {rows.map((d, i) => {
        const p = problems[i];
        const id = `fx-${d.id}`;
        return (
          <fieldset key={d.id} className="grid grid-cols-2 gap-2 rounded-md border p-3 sm:grid-cols-6" aria-label={`Bill ${i + 1}`}>
            <div className="col-span-2 min-w-0 sm:col-span-1">
              <Label htmlFor={`${id}-v`} className="text-xs">Service</Label>
              <Input id={`${id}-v`} value={d.vendor} maxLength={60} placeholder="Zoho" onChange={(e) => set(i, { vendor: e.target.value })} />
            </div>
            <div className="col-span-2 min-w-0 sm:col-span-3">
              <Label htmlFor={`${id}-l`} className="text-xs">What for</Label>
              <Input id={`${id}-l`} value={d.label} maxLength={120} placeholder="CRM seats" onChange={(e) => set(i, { label: e.target.value })} />
            </div>
            <div className="min-w-0">
              <Label htmlFor={`${id}-u`} className="text-xs">$ a month</Label>
              <Input id={`${id}-u`} inputMode="decimal" value={d.usd} placeholder="0.00" onChange={(e) => set(i, { usd: e.target.value })} />
            </div>
            <div className="min-w-0">
              <Label htmlFor={`${id}-a`} className="text-xs">App</Label>
              <Select value={d.app} onValueChange={(a) => set(i, { app: a as Draft["app"] })}>
                <SelectTrigger id={`${id}-a`}><SelectValue /></SelectTrigger>
                <SelectContent>{(["both", "sales_os", "uic"] as const).map((a) => <SelectItem key={a} value={a}>{APP_LABEL[a]}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="col-span-2 grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-end gap-2 sm:col-span-6 md:max-w-xl">
              <div className="min-w-0">
                <Label htmlFor={`${id}-f`} className="text-xs">First month</Label>
                <Input id={`${id}-f`} type="month" placeholder="2026-12" value={d.from} onChange={(e) => set(i, { from: e.target.value })} />
              </div>
              <div className="min-w-0">
                <Label htmlFor={`${id}-t`} className="text-xs">Last month (optional)</Label>
                <Input id={`${id}-t`} type="month" placeholder="2027-03" value={d.to} onChange={(e) => set(i, { to: e.target.value })} />
              </div>
              <Button variant="ghost" size="icon" aria-label={`Remove bill ${d.vendor || i + 1}`} onClick={() => setRows((r) => r.filter((_, j) => j !== i))}><Trash2 /></Button>
            </div>
            {p && tried && <p role="alert" className="col-span-2 text-xs text-destructive sm:col-span-6">{p}</p>}
          </fieldset>
        );
      })}
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" disabled={busy || rows.length >= 100}
          onClick={() => setRows((r) => [...r, { id: newId(), vendor: "", label: "", usd: "", app: "both", from: thisMonth(), to: "" }])}>
          <Plus /> Add a bill
        </Button>
        <Button size="sm" disabled={busy || !dirty} onClick={() => void save()}>
          {busy ? <Loader2 className="animate-spin" /> : null} Save bills
        </Button>
        {dirty && <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setRows(saved.map(toDraft)); setTried(false); }}>Undo changes</Button>}
      </div>
    </div>
  );
}

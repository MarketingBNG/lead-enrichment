import { useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { request } from "../api";
import { Badge, ErrorBox, Loading, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

/** GET /api/admin/spending (service/src/services/spending.ts). */
type App = "sales_os" | "uic";
interface SpendLine { vendor: string; feature: string; kind: "usage" | "plan"; units: number | null; unit: string | null; usd: number | null; estimated: boolean }
interface AppSpend { app: App; month: string; updatedAt: string; lines: SpendLine[] }
type UicSpend = { status: "ok"; spend: AppSpend } | { status: "off" | "error"; message: string };
interface SpendingView {
  month: string; current: boolean; salesOs: AppSpend; uic: UicSpend; aiLogSince: string | null;
  totals: { usage: { sales_os: number; uic: number | null }; total: number; complete: boolean };
}

const APP_LABEL: Record<App, string> = { sales_os: "Sales OS", uic: "UIC dialer" };
const VENDOR: Record<string, string> = {
  anthropic: "Claude (Anthropic)", gemini: "Gemini (Google)", apollo: "Apollo", clay: "Clay", pdl: "People Data Labs", fireflies: "Fireflies",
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

interface Row { key: string; app: App; vendor: string; what: string; use: string; usd: number | null; note?: string }

/** Admin: what Sales OS and the UIC dialer cost in a month. Figures only: nothing here pauses or limits anything. */
export function SpendingPage() {
  const list = useMemo(() => months(), []);
  const [month, setMonth] = useState(list[0]!);
  const q = useAsync(() => request<SpendingView>("GET", `/sapi/admin/spending?month=${month}`), [month]);
  // Another month is loading: show nothing rather than the last month's figures under the new month's name.
  const v = q.data && q.data.month === month ? q.data : undefined;

  const rows: Row[] = useMemo(() => {
    if (!v) return [];
    const usage = (a: AppSpend): Row[] => a.lines.map((l, i) => ({
      key: `${a.app}:${i}`, app: a.app, vendor: vendorName(l.vendor), what: featureName(l.feature), use: units(l), usd: l.usd,
      note: l.usd === null ? "In the plan" : undefined,
    }));
    return [...usage(v.salesOs), ...(v.uic.status === "ok" ? usage(v.uic.spend) : [])]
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
        What Sales OS and the UIC dialer use each month: AI dollars, plus credits and minutes used from paid plans. AI dollars are
        estimates at list prices, so the invoice can differ a little. This page only shows figures; it never stops anything.
      </p>
      <ErrorBox error={q.error} onRetry={q.reload} />
      {q.error ? null : !v ? <Loading label="Loading spending" rows={3} /> : (
        <Card className="grid grid-cols-[minmax(0,1fr)] gap-4 p-4 sm:p-6">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <div className="col-span-2 sm:col-span-1">
              <Stat label={v.current ? "Total so far" : "Total"} value={usd(v.totals.total)} note={v.totals.complete ? undefined : "Without the UIC dialer's use"} />
            </div>
            <Stat label="Sales OS use" value={usd(v.totals.usage.sales_os)} />
            <Stat label="UIC dialer use" value={v.totals.usage.uic === null ? "—" : usd(v.totals.usage.uic)} note={v.totals.usage.uic === null ? "Not read" : undefined} />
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
    </section>
  );
}

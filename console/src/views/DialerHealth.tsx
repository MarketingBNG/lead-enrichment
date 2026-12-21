import { RefreshCw } from "lucide-react";
import { request } from "../api";
import { ago } from "../notifications";
import { Badge, ErrorBox, Loading, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/** What the dialer's API key did in the last 24 hours (GET /api/admin/dialer-link/health). */
interface DialerHealth {
  status: "off" | "check" | "ok";
  keys: string[];
  hours: number;
  link: { enabled: boolean; lastSend: { at: string; event: string; status: number; ok: boolean } | null };
  asked: { people: number; calls: number; lastAt: string | null };
  callLogs: { calls: number; lastAt: string | null };
  outcomes: { calls: number; lastAt: string | null };
  refused: { total: number; rateLimited: number; people: Array<{ who: string; calls: number }>; other: Array<{ status: number; method: string; route: string; calls: number }> };
  notLeads?: number;
  pendingOutcomes: number;
  warnings: string[];
}

const STATUS = { ok: { tone: "ok", text: "Working" }, check: { tone: "warn", text: "Needs a look" }, off: { tone: "neutral", text: "Not connected" } } as const;

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="min-w-0 rounded-md border bg-muted/30 p-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-xl font-semibold tabular-nums">{value}</div>
      {note ? <div className="mt-0.5 break-words text-xs text-muted-foreground">{note}</div> : null}
    </div>
  );
}

/** Admin: is the dialer connection working? Sits under the Dialer link settings. */
export function DialerHealthCard({ reloadKey = "" }: { /** Changes when the settings above change (saved, switched on, test sent): the card then reads again. */ reloadKey?: string }) {
  const q = useAsync(() => request<DialerHealth>("GET", "/sapi/admin/dialer-link/health"), [reloadKey]);
  const h = q.data;
  const now = Date.now();
  const last = (iso: string | null | undefined) => {
    if (!iso) return "none yet";
    const a = ago(iso, now);
    return a === "just now" ? a : `last ${a}`;
  };
  return (
    <section aria-labelledby="dialerhealth-h" className="mb-8">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <h2 id="dialerhealth-h" className="text-lg font-semibold tracking-tight">Dialer connection</h2>
        {h && <Badge tone={STATUS[h.status].tone}>{STATUS[h.status].text}</Badge>}
        <Button variant="ghost" size="sm" className="ml-auto" disabled={q.loading} onClick={q.reload} aria-label="Refresh the dialer connection">
          <RefreshCw className={q.loading ? "animate-spin" : ""} /> <span className="hidden sm:inline">Refresh</span>
        </Button>
      </div>
      <p className="mb-4 text-sm text-muted-foreground">What the dialer did with Sales OS in the last {h?.hours ?? 24} hours, read from the API call log.</p>
      <ErrorBox error={q.error} onRetry={q.reload} />
      {q.error ? null : !h ? <Loading label="Loading the dialer connection" rows={2} /> : (
        <Card className="grid grid-cols-[minmax(0,1fr)] gap-4 p-4 sm:p-6">
          {h.warnings.length > 0 && (
            <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5 text-sm" aria-label="Things to check">
              {h.warnings.map((w) => (
                <li key={w} className="flex items-start gap-2">
                  <span aria-hidden className="mt-1.5 size-1.5 shrink-0 rounded-full bg-warning" />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{w}</span>
                </li>
              ))}
            </ul>
          )}
          {h.keys.length > 0 && (
            <>
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <Stat label="Lead requests from the dialer" value={h.asked.calls.toLocaleString()} note={`${h.asked.people} ${h.asked.people === 1 ? "person" : "people"}, ${last(h.asked.lastAt)}`} />
                <Stat label="Call logs received" value={h.callLogs.calls.toLocaleString()} note={h.notLeads ? `${last(h.callLogs.lastAt)}; ${h.notLeads.toLocaleString()} calls to numbers that are not Sales OS leads were skipped` : last(h.callLogs.lastAt)} />
                <Stat label="Outcomes received" value={h.outcomes.calls.toLocaleString()} note={last(h.outcomes.lastAt)} />
                <Stat label="Requests refused or failed" value={h.refused.total.toLocaleString()}
                  note={h.refused.rateLimited ? `${h.refused.rateLimited} blocked for too many requests a minute` : "none blocked for too many requests"} />
              </div>
              <p className="text-xs text-muted-foreground">
                Key{h.keys.length === 1 ? "" : "s"}: {h.keys.join(", ")}.{" "}
                {h.refused.other.length > 0 ? `Other refusals: ${h.refused.other.map(refusalText).join("; ")}. ` : ""}
                {h.pendingOutcomes > 0 ? `${h.pendingOutcomes} ${h.pendingOutcomes === 1 ? "lead has" : "leads have"} a dialer call and no outcome yet. ` : ""}
                {h.link.lastSend ? `Last update sent to the dialer: ${ago(h.link.lastSend.at, now)} (${h.link.lastSend.event}, ${h.link.lastSend.ok ? "accepted" : h.link.lastSend.status || "no answer"}).` : "No update has been sent to the dialer yet."}
              </p>
            </>
          )}
        </Card>
      )}
    </section>
  );
}

/** A refusal in plain words where we know what it means; otherwise the code and route. */
function refusalText(o: { status: number; method: string; route: string; calls: number }): string {
  if (o.route.endsWith("/handover") && o.status === 400) return `${o.calls} lead hand-overs to someone who is not a rep in Sales OS`;
  if (o.route.endsWith("/outcome") && o.status === 403) return `${o.calls} outcomes for a lead another rep holds`;
  if (o.route.endsWith("/outcome") && o.status === 409) return `${o.calls} outcomes sent twice`;
  return `${o.calls} refused with code ${o.status} on ${o.method} ${o.route}`;
}

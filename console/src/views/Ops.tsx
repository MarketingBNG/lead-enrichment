import { useState } from "react";
import { CheckCircle2, Loader2, RefreshCw, RotateCcw, ChevronRight } from "lucide-react";
import { api } from "../api";
import type { LlmKeysStatus } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, PageHeader, pct, toastError, toastOk, useAsync } from "../ui";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SortHead, useSort } from "@/components/ui/sort-head";

/** True once a key marked out of credit is due to be tried again (the server then lets it serve). */
const retryDue = (nextProbeAt: string | null | undefined) => !!nextProbeAt && new Date(nextProbeAt).getTime() <= Date.now();
type KeyRow = LlmKeysStatus["keys"][number];
/** Why a key stopped, in words: no credit left, or a spending limit set on its account (which comes back by itself). */
const stopLabel = (k: KeyRow) => k.stop?.kind === "limit" ? "Spending limit reached" : k.stop?.kind === "credit" ? "Out of credit" : "Stopped (no credit or a spending limit)";

/** Green "All systems normal" line, or a count of what needs a look. Used at the top of the Admin page. */
export function HealthLine() {
  const s = useAsync(() => api.opsSummary(), []);
  const keys = useAsync(() => api.llmKeys(), []);
  if (!s.data) return null;
  const problems: string[] = [];
  if (s.data.leadMirrorConverted && !s.data.leadMirrorConverted.ok) problems.push("Zoho lead copy check failed (details below)");
  if (s.data.deadLetterCount > 0) problems.push(`${s.data.deadLetterCount} failed ${s.data.deadLetterCount === 1 ? "event" : "events"}`);
  if (s.data.creditFailedResearch) problems.push("AI account out of credit or at its spending limit");
  else if (keys.data && keys.data.keys.length > 0 && keys.data.activeResearch === null) problems.push("All AI keys stopped (out of credit or at a spending limit)");
  // A cut-short answer is asked again automatically: a few a week are normal; the server flags it when over 1% of the week's answers.
  if (s.data.researchCutShortHigh) problems.push(`AI answers cut short ${s.data.researchCutShort} times this week${s.data.researchAnswers ? ` (${pct(s.data.researchCutShort! / s.data.researchAnswers)} of answers)` : ""}`);
  if (problems.length === 0) {
    return <div role="status" className="mb-4 flex items-center gap-2 rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-sm font-medium text-success"><CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" /> All systems normal</div>;
  }
  return <div role="status" className="mb-4 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm font-medium">Needs a look: {problems.join(", ")}.</div>;
}

/** A folded section: title and a one-line summary; details open on click. */
function Fold({ title, summary, tone, children }: { title: string; summary?: React.ReactNode; tone?: "ok" | "warn" | "danger"; children: React.ReactNode }) {
  return (
    <details className="group mb-3 rounded-lg border bg-card">
      <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
        <span className="font-medium">{title}</span>
        {summary != null && <span className="ml-auto text-right text-sm">{tone ? <Badge tone={tone}>{summary}</Badge> : <span className="text-muted-foreground">{summary}</span>}</span>}
      </summary>
      <div className="border-t px-4 py-4">{children}</div>
    </details>
  );
}

export function OpsPage({ embedded = false }: { embedded?: boolean } = {}) {
  const s = useAsync(() => api.opsSummary(), []);
  const dl = useAsync(() => api.deadLetters(), []);
  const keys = useAsync(() => api.llmKeys(), []);
  const ds = useSort(dl.data, { event: (d) => d.event.event_type, object: (d) => `${d.event.object_type} ${d.event.object_id}`, reason: (d) => d.reason, created: (d) => d.createdAt });
  const [busy, setBusy] = useState<string | null>(null);
  const [replaying, setReplaying] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const retryKeys = async () => {
    setRetrying(true);
    try { await api.retryLlmKeys(); toastOk("Keys will be tried again", "The next AI task uses them now. A key still stopped is marked again."); keys.reload(); s.reload(); }
    catch (e) { toastError(e, "Could not reset the keys"); }
    finally { setRetrying(false); }
  };
  const [msg, setMsg] = useState<string>();
  const [err, setErr] = useState<unknown>();

  const replay = async (id: string) => {
    setBusy(id); setErr(undefined); setMsg(undefined);
    try { await api.replay(id); const m = "The failed event was sent again."; setMsg(m); toastOk("Sent again", m); dl.reload(); s.reload(); }
    catch (e) { setErr(e); toastError(e, "Could not send it again"); }
    finally { setBusy(null); }
  };

  const stats = s.data && [
    { l: "Events waiting to run", v: s.data.backlog },
    { l: "Failed events", v: s.data.deadLetterCount },
    { l: "Share of events that failed", v: pct(s.data.errorRate) },
    { l: "Share of events received twice", v: pct(s.data.duplicateRate) },
  ];

  return (
    <section aria-labelledby="ops-h">
      {embedded ? <h2 id="ops-h" className="mb-3 text-lg font-semibold tracking-tight">System</h2> : null}
      {embedded ? null : <PageHeader id="ops-h" title="Ops">
        <Button size="sm" variant="outline" disabled={s.loading || dl.loading} onClick={() => { setErr(undefined); setMsg(undefined); s.reload(); dl.reload(); keys.reload(); }}>
          <RefreshCw className={s.loading || dl.loading ? "animate-spin" : undefined} /> Refresh
        </Button>
      </PageHeader>}
      <ErrorBox error={s.error} onRetry={s.reload} />
      {s.loading && !s.data ? <Loading rows={2} /> : null}
      {s.data?.leadMirrorConverted && !s.data.leadMirrorConverted.ok && (
        <Alert variant="destructive" className="mb-4"><AlertDescription>{s.data.leadMirrorConverted.message}</AlertDescription></Alert>
      )}
      {!!s.data?.creditFailedResearch && (
        <Alert className="mb-4"><AlertDescription>
          {s.data.creditFailedResearch} {s.data.creditFailedResearch === 1 ? "lead's" : "leads'"} research failed because the AI account ran out of credit or reached its spending limit. It will run again by itself once a key works.
        </AlertDescription></Alert>
      )}
      {!!s.data?.researchCutShort && (
        <Alert className="mb-4"><AlertDescription>
          In the last 7 days the AI cut its research answer short {s.data.researchCutShort} {s.data.researchCutShort === 1 ? "time" : "times"}{s.data.researchAnswers ? ` out of ${s.data.researchAnswers.toLocaleString()} answers (${pct(s.data.researchCutShort / s.data.researchAnswers)})` : ""} because it ran out of room. The app asks again for a shorter answer. {s.data.researchCutShortHigh ? "That is more than 1% of answers: tell the developer." : "Under 1% of answers is normal."}
        </AlertDescription></Alert>
      )}
      <Fold title="AI keys" summary={!keys.data ? undefined : keys.data.keys.length === 0 ? "None set" : keys.data.activeResearch ? "Working" : "All stopped"} tone={!keys.data ? undefined : keys.data.keys.length === 0 || !keys.data.activeResearch ? "danger" : "ok"}>
        <div>
          <ErrorBox error={keys.error} onRetry={keys.reload} />
          {keys.loading && !keys.data ? <Loading rows={2} /> : keys.data && (
            keys.data.keys.length === 0 ? <Empty>No AI key is configured.</Empty> : (
              <>
                <p className="mb-3 text-sm">
                  Research is using <strong>{keys.data.activeResearch ?? "no key (all are out of credit or at their spending limit)"}</strong>
                  {keys.data.activeOther !== keys.data.activeResearch && <>; other AI tasks use <strong>{keys.data.activeOther ?? "no key"}</strong></>}.
                </p>
                <ul className="space-y-2" aria-label="AI keys">
                  {keys.data.keys.map((k) => (
                    <li key={k.label} className="flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">
                      <code className="font-mono text-xs">{k.label}</code>
                      {k.exhaustedAt ? (retryDue(k.nextProbeAt)
                        ? <Badge tone="warn">{stopLabel(k)} since <time dateTime={k.exhaustedAt}>{fmtDate(k.exhaustedAt)}</time>, retrying</Badge>
                        : <Badge tone="danger">{stopLabel(k)} since <time dateTime={k.exhaustedAt}>{fmtDate(k.exhaustedAt)}</time></Badge>) : <Badge tone="ok">OK</Badge>}
                      {k.exhaustedAt && k.stop?.kind === "limit" && <span className="text-xs">Someone set this limit on the AI account: raise it there{k.stop.until ? <>, or it comes back on <time dateTime={k.stop.until}>{fmtDate(k.stop.until)}</time></> : null}.</span>}
                      {k.exhaustedAt && k.stop?.kind === "credit" && <span className="text-xs">Buy credits on the AI account.</span>}
                      {k.nextProbeAt && <span className="text-xs text-muted-foreground">{retryDue(k.nextProbeAt) ? "Retry due now" : <>Will be retried after <time dateTime={k.nextProbeAt}>{fmtDate(k.nextProbeAt)}</time></>}; all marks reset on the 1st of the month.</span>}
                    </li>
                  ))}
                </ul>
                {keys.data.keys.some((k) => k.exhaustedAt && !retryDue(k.nextProbeAt)) && (
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
                    <Button size="sm" variant="outline" disabled={retrying} onClick={retryKeys}>
                      {retrying ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RotateCcw aria-hidden="true" />} Credit added or limit raised? Try the keys now
                    </Button>
                    <span className="text-xs text-muted-foreground">Otherwise they are tried again only at the time shown above.</span>
                  </div>
                )}
              </>
            )
          )}
        </div>
      </Fold>

      <Fold title="Technical numbers" summary="Event counts">
        <div>
      {stats && (
        <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          {stats.map((x) => (
            <Card key={x.l} className="p-4">
              <div className="text-2xl font-bold tabular-nums">{x.v}</div>
              <div className="text-xs text-muted-foreground">{x.l}</div>
            </Card>
          ))}
        </div>
      )}
      {s.data && (
        <Card className="mb-4" aria-labelledby="ebs-h" role="region">
          <CardHeader><CardTitle id="ebs-h">Events by status</CardTitle></CardHeader>
          <CardContent>
            {Object.keys(s.data.eventsByStatus).length === 0 ? <Empty>No events yet.</Empty> : (
              <Table>
                <TableCaption className="sr-only">Events by status</TableCaption>
                <TableBody>
                  {Object.entries(s.data.eventsByStatus).map(([k, v]) => (
                    <TableRow key={k}>
                      <TableHead scope="row" className="text-sm font-medium normal-case tracking-normal text-foreground">{k.replace(/_/g, " ")}</TableHead>
                      <TableCell className="text-right tabular-nums">{v}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      )}

        </div>
      </Fold>

      {(dl.loading && !dl.data) || dl.error || err || msg || (dl.data ?? []).length > 0 ? <Fold title="Failed events" summary={`${(dl.data ?? []).filter((d) => !d.replayedAt).length} to send again`} tone={(dl.data ?? []).some((d) => !d.replayedAt) ? "warn" : "ok"}>
        <p className="mb-3 text-sm text-muted-foreground">These events could not be processed. Send them again once the cause is fixed.</p>
        <div>
          {msg && <Alert variant="success" role="status" className="mb-3"><AlertDescription>{msg}</AlertDescription></Alert>}
          <ErrorBox error={err ?? dl.error} onRetry={err ? undefined : dl.reload} />
          {dl.error ? null : dl.loading && !dl.data ? <Loading /> : (dl.data ?? []).length === 0 ? null : (
            <>
            <ul className="space-y-3 md:hidden" aria-label="Failed events">
              {ds.sorted.map((d) => (
                <li key={d.id} className="rounded-lg border p-3 text-sm">
                  <code className="break-all font-mono text-xs">{d.event.event_type}</code>
                  <div className="break-all text-xs text-muted-foreground">{d.event.idempotency_key}</div>
                  <div className="mt-2 break-words">{d.event.object_type} {d.event.object_id}</div>
                  <div className="mt-1 break-words text-muted-foreground">{d.reason}</div>
                  <div className="mt-1 text-xs text-muted-foreground"><time dateTime={d.createdAt}>{fmtDate(d.createdAt)}</time></div>
                  <div className="mt-3">
                    {d.replayedAt ? <Badge tone="ok">Sent again {fmtDate(d.replayedAt)}</Badge> : (
                      <Button size="sm" variant="outline" className="w-full" disabled={busy !== null} onClick={() => setReplaying(d.id)} aria-label={`Send again ${d.event.event_type} ${d.event.object_id}`}>
                        {busy === d.id ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                        {busy === d.id ? "Sending…" : "Send again"}
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            <Table className="max-md:hidden">
              <TableCaption className="sr-only">Failed events</TableCaption>
              <TableHeader>
                <TableRow><SortHead k="event" label="What happened" sort={ds.sort} onSort={ds.toggle} /><SortHead k="object" label="Record" sort={ds.sort} onSort={ds.toggle} /><SortHead k="reason" label="Reason" sort={ds.sort} onSort={ds.toggle} /><SortHead k="created" label="Created" sort={ds.sort} onSort={ds.toggle} /><TableHead scope="col"><span className="sr-only">Actions</span></TableHead></TableRow>
              </TableHeader>
              <TableBody>
                {ds.sorted.map((d) => (
                  <TableRow key={d.id}>
                    <TableCell><code className="font-mono text-xs">{d.event.event_type}</code><div className="text-xs text-muted-foreground break-all">{d.event.idempotency_key}</div></TableCell>
                    <TableCell>{d.event.object_type} {d.event.object_id}</TableCell>
                    <TableCell className="max-w-[28rem] break-words">{d.reason}</TableCell>
                    <TableCell className="whitespace-nowrap"><time dateTime={d.createdAt}>{fmtDate(d.createdAt)}</time></TableCell>
                    <TableCell>
                      {d.replayedAt ? <Badge tone="ok">Sent again {fmtDate(d.replayedAt)}</Badge> : (
                        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => setReplaying(d.id)} aria-label={`Send again ${d.event.event_type} ${d.event.object_id}`}>
                          {busy === d.id ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                          {busy === d.id ? "Sending…" : "Send again"}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            </>
          )}
        </div>
      </Fold> : null}
      <ConfirmDialog open={replaying !== null} onOpenChange={(o) => { if (!o) setReplaying(null); }} title="Send this event again?" confirmLabel="Send again"
        description="It will be processed once more. Do this only after the cause is fixed." onConfirm={() => { if (replaying) void replay(replaying); }} />
    </section>
  );
}

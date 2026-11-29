import { useState } from "react";
import { Loader2, RefreshCw, RotateCcw } from "lucide-react";
import { api } from "../api";
import { Badge, Empty, ErrorBox, fmtDate, Loading, PageHeader, pct, toastError, toastOk, useAsync } from "../ui";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SortHead, useSort } from "@/components/ui/sort-head";

/** True once a key marked out of credit is due to be tried again (the server then lets it serve). */
const retryDue = (nextProbeAt: string | null | undefined) => !!nextProbeAt && new Date(nextProbeAt).getTime() <= Date.now();

export function OpsPage() {
  const s = useAsync(() => api.opsSummary(), []);
  const dl = useAsync(() => api.deadLetters(), []);
  const keys = useAsync(() => api.llmKeys(), []);
  const ds = useSort(dl.data, { event: (d) => d.event.event_type, object: (d) => `${d.event.object_type} ${d.event.object_id}`, reason: (d) => d.reason, created: (d) => d.createdAt });
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string>();
  const [err, setErr] = useState<unknown>();

  const replay = async (id: string) => {
    setBusy(id); setErr(undefined); setMsg(undefined);
    try { await api.replay(id); const m = `Dead letter ${id} was replayed.`; setMsg(m); toastOk("Replayed", m); dl.reload(); s.reload(); }
    catch (e) { setErr(e); toastError(e, "Replay failed"); }
    finally { setBusy(null); }
  };

  const stats = s.data && [
    { l: "Backlog", v: s.data.backlog },
    { l: "Dead letters", v: s.data.deadLetterCount },
    { l: "Error rate", v: pct(s.data.errorRate) },
    { l: "Duplicate rate", v: pct(s.data.duplicateRate) },
  ];

  return (
    <section aria-labelledby="ops-h">
      <PageHeader id="ops-h" title="Ops">
        <Button size="sm" variant="outline" disabled={s.loading || dl.loading} onClick={() => { setErr(undefined); setMsg(undefined); s.reload(); dl.reload(); keys.reload(); }}>
          <RefreshCw className={s.loading || dl.loading ? "animate-spin" : undefined} /> Refresh
        </Button>
      </PageHeader>
      <ErrorBox error={s.error} onRetry={s.reload} />
      {s.loading && !s.data ? <Loading rows={2} /> : stats && (
        <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          {stats.map((x) => (
            <Card key={x.l} className="p-4">
              <div className="text-2xl font-bold tabular-nums">{x.v}</div>
              <div className="text-xs text-muted-foreground">{x.l}</div>
            </Card>
          ))}
        </div>
      )}
      {s.data?.leadMirrorConverted && !s.data.leadMirrorConverted.ok && (
        <Alert variant="destructive" className="mb-4"><AlertDescription>{s.data.leadMirrorConverted.message}</AlertDescription></Alert>
      )}
      {!!s.data?.creditFailedResearch && (
        <Alert className="mb-4"><AlertDescription>
          {s.data.creditFailedResearch} {s.data.creditFailedResearch === 1 ? "lead's" : "leads'"} research failed because the AI account ran out of credit. It will run again by itself once a key works.
        </AlertDescription></Alert>
      )}
      {!!s.data?.researchCutShort && (
        <Alert className="mb-4"><AlertDescription>
          In the last 7 days the AI cut its research answer short {s.data.researchCutShort} {s.data.researchCutShort === 1 ? "time" : "times"} because it ran out of room. The app asks again for a shorter answer. If this keeps growing, tell the developer.
        </AlertDescription></Alert>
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

      <Card className="mb-4" aria-labelledby="keys-h" role="region">
        <CardHeader><CardTitle id="keys-h">AI keys</CardTitle></CardHeader>
        <CardContent>
          <ErrorBox error={keys.error} onRetry={keys.reload} />
          {keys.loading && !keys.data ? <Loading rows={2} /> : keys.data && (
            keys.data.keys.length === 0 ? <Empty>No AI key is configured.</Empty> : (
              <>
                <p className="mb-3 text-sm">
                  Research is using <strong>{keys.data.activeResearch ?? "no key (all are out of credit)"}</strong>
                  {keys.data.activeOther !== keys.data.activeResearch && <>; other AI tasks use <strong>{keys.data.activeOther ?? "no key"}</strong></>}.
                </p>
                <ul className="space-y-2" aria-label="AI keys">
                  {keys.data.keys.map((k) => (
                    <li key={k.label} className="flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">
                      <code className="font-mono text-xs">{k.label}</code>
                      {k.exhaustedAt ? (retryDue(k.nextProbeAt)
                        ? <Badge tone="warn">Out of credit since <time dateTime={k.exhaustedAt}>{fmtDate(k.exhaustedAt)}</time>, retrying</Badge>
                        : <Badge tone="danger">Out of credit since <time dateTime={k.exhaustedAt}>{fmtDate(k.exhaustedAt)}</time></Badge>) : <Badge tone="ok">OK</Badge>}
                      {k.nextProbeAt && <span className="text-xs text-muted-foreground">{retryDue(k.nextProbeAt) ? "Retry due now" : <>Will be retried after <time dateTime={k.nextProbeAt}>{fmtDate(k.nextProbeAt)}</time></>}; all marks reset on the 1st of the month.</span>}
                    </li>
                  ))}
                </ul>
              </>
            )
          )}
        </CardContent>
      </Card>

      <Card aria-labelledby="dl-h" role="region">
        <CardHeader><CardTitle id="dl-h">Dead letters</CardTitle></CardHeader>
        <CardContent>
          {msg && <Alert variant="success" role="status" className="mb-3"><AlertDescription>{msg}</AlertDescription></Alert>}
          <ErrorBox error={err ?? dl.error} onRetry={err ? undefined : dl.reload} />
          {dl.error ? null : dl.loading && !dl.data ? <Loading /> : (dl.data ?? []).length === 0 ? <Empty>No dead letters.</Empty> : (
            <>
            <ul className="space-y-3 md:hidden" aria-label="Dead-lettered events">
              {ds.sorted.map((d) => (
                <li key={d.id} className="rounded-lg border p-3 text-sm">
                  <code className="break-all font-mono text-xs">{d.event.event_type}</code>
                  <div className="break-all text-xs text-muted-foreground">{d.event.idempotency_key}</div>
                  <div className="mt-2 break-words">{d.event.object_type} {d.event.object_id}</div>
                  <div className="mt-1 break-words text-muted-foreground">{d.reason}</div>
                  <div className="mt-1 text-xs text-muted-foreground"><time dateTime={d.createdAt}>{fmtDate(d.createdAt)}</time></div>
                  <div className="mt-3">
                    {d.replayedAt ? <Badge tone="ok">Replayed {fmtDate(d.replayedAt)}</Badge> : (
                      <Button size="sm" variant="outline" className="w-full" disabled={busy !== null} onClick={() => replay(d.id)} aria-label={`Replay ${d.event.event_type} ${d.event.object_id}`}>
                        {busy === d.id ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                        {busy === d.id ? "Replaying…" : "Replay"}
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            <Table className="max-md:hidden">
              <TableCaption className="sr-only">Dead-lettered events</TableCaption>
              <TableHeader>
                <TableRow><SortHead k="event" label="Event" sort={ds.sort} onSort={ds.toggle} /><SortHead k="object" label="Object" sort={ds.sort} onSort={ds.toggle} /><SortHead k="reason" label="Reason" sort={ds.sort} onSort={ds.toggle} /><SortHead k="created" label="Created" sort={ds.sort} onSort={ds.toggle} /><TableHead scope="col"><span className="sr-only">Actions</span></TableHead></TableRow>
              </TableHeader>
              <TableBody>
                {ds.sorted.map((d) => (
                  <TableRow key={d.id}>
                    <TableCell><code className="font-mono text-xs">{d.event.event_type}</code><div className="text-xs text-muted-foreground break-all">{d.event.idempotency_key}</div></TableCell>
                    <TableCell>{d.event.object_type} {d.event.object_id}</TableCell>
                    <TableCell className="max-w-[28rem] break-words">{d.reason}</TableCell>
                    <TableCell className="whitespace-nowrap"><time dateTime={d.createdAt}>{fmtDate(d.createdAt)}</time></TableCell>
                    <TableCell>
                      {d.replayedAt ? <Badge tone="ok">Replayed {fmtDate(d.replayedAt)}</Badge> : (
                        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => replay(d.id)} aria-label={`Replay ${d.event.event_type} ${d.event.object_id}`}>
                          {busy === d.id ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                          {busy === d.id ? "Replaying…" : "Replay"}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            </>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

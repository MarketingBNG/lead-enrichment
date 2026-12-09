import { useState } from "react";
import { api, type LeadCall } from "../api";
import { Badge, Empty, ErrorBox, Loading, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";


const DIRECTION: Record<string, string> = { outbound: "Outgoing", inbound: "Incoming", missed: "Missed (from the lead)" };
const SHOWN = 10;
/** The most calls the server returns (GET /leads/:id/calls). */
const MAX = 100;

/** The first 280 characters / 4 lines of a note; a link the cut would break is dropped rather than shown pointing at the wrong address. */
const cut = (t: string) => t.slice(0, 280).split("\n").slice(0, 4).join("\n").replace(/https?:\/\/[^\s<>"]*$/, "").trimEnd();
const duration = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`);

/** Notes as text, with web links clickable (http/https only; everything else stays plain text). */
function NotesText({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s<>"]+)/g);
  return (
    <p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">
      {parts.map((p, i) => (i % 2 === 1 // split() puts each captured link at an odd index
        ? <a key={i} href={p} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2 break-all">{p}</a>
        : <span key={i}>{p}</span>))}
    </p>
  );
}

function CallItem({ c }: { c: LeadCall }) {
  const [open, setOpen] = useState(false);
  const long = !!c.notes && (c.notes.length > 280 || c.notes.split("\n").length > 4);
  const notes = c.notes && long && !open ? `${cut(c.notes)} …` : c.notes;
  const facts = [c.by, c.durationSec !== undefined && c.direction !== "missed" ? duration(c.durationSec) : null].filter(Boolean).join(" · ");
  return (
    <li className="border-b pb-3 last:border-b-0 last:pb-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          <span className={c.direction === "missed" ? "font-medium text-amber-700 dark:text-amber-400" : "font-medium"}>{c.direction ? DIRECTION[c.direction] : "Call"}</span>
          {c.result && <Badge>{c.result}</Badge>}
          {facts && <span className="text-muted-foreground">{facts}</span>}
        </span>
        <span className="text-xs text-muted-foreground">{new Date(c.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</span>
      </div>
      {notes && <NotesText text={notes} />}
      <div className="mt-1 flex flex-wrap items-center gap-x-4">
        {long && <button type="button" className="inline-block py-1 text-xs text-primary underline underline-offset-2" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? "Show less" : "Show the whole note"}</button>}
        {c.recordingUrl && <a href={c.recordingUrl} target="_blank" rel="noopener noreferrer" className="inline-block py-1 text-xs text-primary underline underline-offset-2">Recording</a>}
      </div>
    </li>
  );
}

/** The calls logged on this lead in Zoho, newest first: in / out / missed, who, how long, result, the dialer's summary and recording. Read-only. */
export function LeadCallsCard({ id }: { id: string }) {
  const r = useAsync(() => api.leadCalls(id), [id]);
  const [all, setAll] = useState(false);
  const calls = r.data?.calls ?? [];
  const shown = all ? calls : calls.slice(0, SHOWN);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Calls</CardTitle>
        <CardDescription>Calls logged in Zoho on this lead, newest first, with the dialer's notes and summary.</CardDescription>
      </CardHeader>
      <CardContent>
        {r.loading && !r.data ? <Loading label="Loading calls" /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : r.data?.calls === null ? (
          <Empty>Zoho's calls could not be read just now. Try again in a minute.</Empty>
        ) : calls.length === 0 ? <Empty>No calls logged in Zoho yet.</Empty> : (
          <>
            <ol className="space-y-3">{shown.map((c) => <CallItem key={c.id} c={c} />)}</ol>
            {calls.length > SHOWN && <Button variant="outline" size="sm" className="mt-3" onClick={() => setAll(!all)}>{all ? "Show fewer" : calls.length >= MAX ? `Show the newest ${MAX}` : `Show all ${calls.length}`}</Button>}
          </>
        )}
      </CardContent>
    </Card>
  );
}

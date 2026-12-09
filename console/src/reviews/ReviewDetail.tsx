import { useState, type ReactNode } from "react";
import { AlertCircle, Check, Loader2, X } from "lucide-react";
import { api, ApiError } from "../api";
import { href } from "../router";
import type { ReviewItem } from "../types";
import { Badge, ErrorBox, fmtDate, Loading, toastError, toastOk, useAsync } from "../ui";
import { PANES } from "./panes";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";

/** What a kind-specific pane hands to the shared decision bar. */
export interface DecisionConfig {
  approveLabel: string;
  /** Returns the edits to send, or a string error to block approval client-side. */
  buildEdits?: () => Record<string, unknown> | string | undefined;
  rejectLabel?: string;
  /** Set false to hide reject (no kinds currently do). */
  canReject?: boolean;
  /** Used when the reviewer leaves the note empty on reject; otherwise a note is required. */
  defaultRejectNote?: string;
  /** Extra content rendered after a successful approval (e.g. "Mark sent"). */
  afterApprove?: (item: ReviewItem, result?: unknown) => ReactNode;
}

export interface PaneProps {
  item: ReviewItem;
  record: Record<string, unknown> | null;
  /** Panes call this during render to register their decision config. */
  children: (cfg: DecisionConfig) => ReactNode;
}

export function ReviewDetailView({ id, onDecided, onClose }: { id: string; onDecided: () => void; onClose: () => void }) {
  const d = useAsync(() => api.getReview(id), [id]);
  if (d.loading && !d.data) return <Card className="p-4"><Loading rows={6} /></Card>;
  if (d.error) return <ErrorBox error={d.error} title="Could not load this item." />;
  if (!d.data) return null;
  const { item, record, audit } = d.data;
  const Pane = PANES[item.kind];

  return (
    <Card aria-labelledby="detail-h" role="article" className="min-w-0">
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3 space-y-0 border-b pb-3">
        <div className="min-w-0">
          <h2 id="detail-h" className="text-lg font-semibold break-words">{item.title}</h2>
          <p className="text-xs text-muted-foreground">
            <span title={`${item.record.type} ${item.record.id}`}>{recordName(item, record)}</span> · created {fmtDate(item.createdAt)}
            {(item.record.type === "lead" || item.record.type === "opportunity") && (
              <> · <a className="tap-link whitespace-nowrap text-primary hover:underline" href={href(`/brief/${item.record.type}/${item.record.id}`)}>Open brief</a></>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <StatusBadge status={item.status} />
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close detail"><X /> Close</Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4 pt-4 text-sm">
        {item.status !== "pending" && (
          <Alert variant="info" role="status">
            <AlertDescription>
              Decided {fmtDate(item.decidedAt)}{item.decidedBy ? ` by ${item.decidedBy}` : ""}.
              {item.decisionNote && <> Note: “{item.decisionNote}”</>}
            </AlertDescription>
          </Alert>
        )}

        {item.status === "pending" && typeof (item.payload as Record<string, unknown>).applyError === "string" && (
          <Alert variant="warning" role="status">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>
              Your last approval was saved but applying it failed: {String((item.payload as Record<string, unknown>).applyError)}.
              {Object.keys(retryEditsOf(item)).length > 0 && " Your edits are kept below. Approve again to retry."}
            </AlertDescription>
          </Alert>
        )}

        <Pane item={item} record={record}>
          {(cfg) => <DecisionBar item={item} cfg={cfg} onDecided={() => { d.reload(); onDecided(); }} />}
        </Pane>

        {audit.length > 0 && (
          <details className="text-xs">
            <summary className="cursor-pointer rounded-sm text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Audit trail ({audit.length})</summary>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              {audit.map((a) => (
                <li key={a.id}>
                  <time dateTime={a.at}>{fmtDate(a.at)}</time> — {a.action.replace(/[_.]/g, " ")} by {a.actorType === "system" ? "Sales OS" : a.actorId}
                  {Object.keys(a.fields).length > 0 && <> ({Object.keys(a.fields).join(", ")})</>}
                  {a.reason && <> · {a.reason}</>}
                </li>
              ))}
            </ul>
          </details>
        )}
      </CardContent>
    </Card>
  );
}

/** The lead's or deal's name (and company) instead of the internal "lead lead_123". */
function recordName(item: ReviewItem, record: Record<string, unknown> | null): string {
  const str = (k: string) => (typeof record?.[k] === "string" ? (record[k] as string).trim() : "");
  const person = [str("firstName"), str("lastName")].filter(Boolean).join(" ") || str("name");
  const label = [person, str("company")].filter(Boolean).join(" · ");
  return label || `${item.record.type === "lead" ? "Lead" : item.record.type === "opportunity" ? "Deal" : item.record.type} ${item.record.id}`;
}

function StatusBadge({ status }: { status: ReviewItem["status"] }) {
  const tone = status === "approved" ? "ok" : status === "rejected" ? "danger" : status === "pending" ? "warn" : "neutral";
  return <Badge tone={tone}>{({ pending: "Waiting for review", approved: "Approved", rejected: "Rejected", superseded: "Replaced by a newer item" } as Record<string, string>)[status] ?? status}</Badge>;
}

/** The retry edits a failed approval left on a reopened item (payload.retryEdits), if any. */
export function retryEditsOf(item: ReviewItem): Record<string, unknown> {
  const r = (item.payload as Record<string, unknown>).retryEdits;
  return r && typeof r === "object" && !Array.isArray(r) ? (r as Record<string, unknown>) : {};
}

/** Fields a 422 response names as missing (body.missing / body.missingFields / body.fields), if any. */
function missingFields(e: ApiError): string[] {
  const b = e.body as Record<string, unknown> | undefined;
  if (!b || typeof b !== "object") return [];
  for (const k of ["missing", "missingFields", "fields"]) {
    const v = b[k];
    if (Array.isArray(v)) return v.map(String);
  }
  return [];
}

function DecisionBar({ item, cfg, onDecided }: { item: ReviewItem; cfg: DecisionConfig; onDecided: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<unknown>();
  const [conflict, setConflict] = useState(false);
  const [approved, setApproved] = useState<ReviewItem | null>(item.status === "approved" ? item : null);
  const [result, setResult] = useState<unknown>();

  if (approved) {
    return (
      <div className="space-y-3">
        <Separator />
        <Alert variant="success" role="status"><Check className="h-4 w-4" /><AlertDescription>Approved.</AlertDescription></Alert>
        {cfg.afterApprove?.(approved, result)}
      </div>
    );
  }
  if (item.status !== "pending") return null;

  const handle = async (kind: "approve" | "reject") => {
    setError(undefined); setConflict(false);
    let edits: Record<string, unknown> | undefined;
    if (kind === "approve" && cfg.buildEdits) {
      const r = cfg.buildEdits();
      if (typeof r === "string") { setError(new Error(r)); toastError(new Error(r), "Cannot approve yet"); return; }
      edits = r;
    }
    const rejectNote = note.trim() || cfg.defaultRejectNote || "";
    if (kind === "reject" && !rejectNote) {
      setError(new Error("Add a note explaining why you are rejecting this."));
      document.getElementById(`note-${item.id}`)?.focus();
      return;
    }
    setBusy(kind);
    try {
      if (kind === "approve") {
        const res = await api.approve(item.id, { edits, note: note.trim() || undefined });
        setResult(res.result);
        setApproved(res.item);
        toastOk("Approved", item.title);
        onDecided();
      } else {
        await api.reject(item.id, rejectNote);
        toastOk("Rejected", item.title);
        onDecided();
      }
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      const body = e instanceof ApiError && e.body && typeof e.body === "object" ? (e.body as Record<string, unknown>) : {};
      if (status === 409) {
        // Possibly our own earlier attempt: the decision is already saved, so show the current state.
        setConflict(true);
        setError(new Error("This item was already decided, possibly by your own earlier attempt. Reload to see the outcome."));
        onDecided();
      } else if (status >= 500 || body.error === "evidence_missing") {
        // The server saves the decision before applying it; a failed apply leaves a fresh copy in the queue.
        setError(status >= 500 ? new Error("Your decision was probably saved, but it could not be applied. Look for a new copy of this item in Reviews and approve it again. If there is none, tell an admin.") : e);
        onDecided();
      } else setError(e);
      toastError(e, kind === "approve" ? "Approval failed" : "Rejection failed");
    } finally {
      setBusy(null);
    }
  };

  const is422 = error instanceof ApiError && error.status === 422;
  const missing = is422 ? missingFields(error) : [];
  const isEvidence422 = is422 && (missing.length > 0 || (error.body as Record<string, unknown> | undefined)?.error === "evidence_missing");

  return (
    <div className="space-y-3">
      <Separator />
      <div className="space-y-1.5">
        <Label htmlFor={`note-${item.id}`}>Note <span className="font-normal text-muted-foreground">(required to reject, optional to approve)</span></Label>
        <Textarea id={`note-${item.id}`} rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
      </div>
      {error !== undefined && (
        <Alert variant={is422 ? "warning" : "destructive"}>
          <AlertCircle className="h-4 w-4" />
          {is422 && <AlertTitle>{isEvidence422 ? "Missing evidence" : "Cannot approve"}</AlertTitle>}
          <AlertDescription>
            {error instanceof Error ? error.message : String(error)}
            {missing.length > 0 && (
              <ul className="mt-1 list-disc pl-5">{missing.map((m) => <li key={m}>{m}</li>)}</ul>
            )}
            {conflict && <> <Button size="sm" variant="outline" className="ml-2" onClick={onDecided}>Reload</Button></>}
          </AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy !== null} onClick={() => handle("approve")}>
          {busy === "approve" ? <Loader2 className="animate-spin" /> : <Check />}
          {busy === "approve" ? "Working…" : cfg.approveLabel}
        </Button>
        {cfg.canReject !== false && (
          <Button variant="destructive-outline" disabled={busy !== null} onClick={() => handle("reject")}>
            {busy === "reject" ? <Loader2 className="animate-spin" /> : <X />}
            {busy === "reject" ? "Working…" : cfg.rejectLabel ?? "Reject"}
          </Button>
        )}
      </div>
    </div>
  );
}

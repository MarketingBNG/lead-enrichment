import { useState, type ReactNode } from "react";
import { api, ApiError } from "../api";
import { href } from "../router";
import type { ReviewItem } from "../types";
import { Badge, ErrorBox, fmtDate, Loading, useAsync } from "../ui";
import { PANES } from "./panes";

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
  afterApprove?: (item: ReviewItem) => ReactNode;
}

export interface PaneProps {
  item: ReviewItem;
  record: Record<string, unknown> | null;
  /** Panes call this during render to register their decision config. */
  children: (cfg: DecisionConfig) => ReactNode;
}

export function ReviewDetailView({ id, onDecided, onClose }: { id: string; onDecided: () => void; onClose: () => void }) {
  const d = useAsync(() => api.getReview(id), [id]);
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <ErrorBox error={d.error} title="Could not load this item." />;
  if (!d.data) return null;
  const { item, record, audit } = d.data;
  const Pane = PANES[item.kind];

  return (
    <article className="card detail" aria-labelledby="detail-h">
      <header className="detail-head">
        <div>
          <h2 id="detail-h">{item.title}</h2>
          <p className="muted small">
            {item.record.type} {item.record.id} · created {fmtDate(item.createdAt)}
            {(item.record.type === "lead" || item.record.type === "opportunity") && (
              <> · <a href={href(`/brief/${item.record.type}/${item.record.id}`)}>Open brief</a></>
            )}
          </p>
        </div>
        <div className="row">
          <StatusBadge status={item.status} />
          <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close detail">Close</button>
        </div>
      </header>

      {item.status !== "pending" && (
        <div className="alert alert-info" role="status">
          Decided {fmtDate(item.decidedAt)}{item.decidedBy ? ` by ${item.decidedBy}` : ""}.
          {item.decisionNote && <> Note: “{item.decisionNote}”</>}
        </div>
      )}

      <Pane item={item} record={record}>
        {(cfg) => <DecisionBar item={item} cfg={cfg} onDecided={() => { d.reload(); onDecided(); }} />}
      </Pane>

      {audit.length > 0 && (
        <details className="audit">
          <summary>Audit trail ({audit.length})</summary>
          <ul className="small">
            {audit.map((a) => (
              <li key={a.id}>
                <time dateTime={a.at}>{fmtDate(a.at)}</time> — {a.action} by {a.actorType} {a.actorId}
                {Object.keys(a.fields).length > 0 && <> ({Object.keys(a.fields).join(", ")})</>}
                {a.reason && <> · {a.reason}</>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </article>
  );
}

function StatusBadge({ status }: { status: ReviewItem["status"] }) {
  const tone = status === "approved" ? "ok" : status === "rejected" ? "danger" : status === "pending" ? "warn" : "neutral";
  return <Badge tone={tone}>{status}</Badge>;
}

function DecisionBar({ item, cfg, onDecided }: { item: ReviewItem; cfg: DecisionConfig; onDecided: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<unknown>();
  const [conflict, setConflict] = useState(false);
  const [approved, setApproved] = useState<ReviewItem | null>(item.status === "approved" ? item : null);

  if (approved) {
    return (
      <div className="decision">
        <div className="alert alert-ok" role="status">Approved.</div>
        {cfg.afterApprove?.(approved)}
      </div>
    );
  }
  if (item.status !== "pending") return null;

  const handle = async (kind: "approve" | "reject") => {
    setError(undefined); setConflict(false);
    let edits: Record<string, unknown> | undefined;
    if (kind === "approve" && cfg.buildEdits) {
      const r = cfg.buildEdits();
      if (typeof r === "string") { setError(new Error(r)); return; }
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
        setApproved(res.item);
        if (!cfg.afterApprove) onDecided();
      } else {
        await api.reject(item.id, rejectNote);
        onDecided();
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setConflict(true);
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="decision">
      <label htmlFor={`note-${item.id}`}>Note <span className="muted small">(required to reject, optional to approve)</span></label>
      <textarea id={`note-${item.id}`} rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
      {error !== undefined && (
        <div className="alert alert-danger" role="alert">
          {error instanceof ApiError && error.status === 422 ? <strong>Missing evidence: </strong> : null}
          {error instanceof ApiError && error.status === 409
            ? "This item was already decided (409). Someone else may have handled it."
            : error instanceof Error ? error.message : String(error)}
          {conflict && <> <button className="btn btn-sm" onClick={onDecided}>Reload</button></>}
        </div>
      )}
      <div className="row">
        <button className="btn btn-primary" disabled={busy !== null} onClick={() => handle("approve")}>
          {busy === "approve" ? "Working…" : cfg.approveLabel}
        </button>
        {cfg.canReject !== false && (
          <button className="btn btn-danger-outline" disabled={busy !== null} onClick={() => handle("reject")}>
            {busy === "reject" ? "Working…" : cfg.rejectLabel ?? "Reject"}
          </button>
        )}
      </div>
    </div>
  );
}

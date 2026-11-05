import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ApiError } from "./api";
import type { Confidence } from "./types";

export interface Async<T> { data?: T; error?: unknown; loading: boolean; reload: () => void }

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): Async<T> {
  const [state, setState] = useState<{ data?: T; error?: unknown; loading: boolean }>({ loading: true });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: undefined }));
    fn().then(
      (data) => alive && setState({ data, loading: false }),
      (error) => alive && setState({ error, loading: false }),
    );
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}

export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 409) return "This item was already decided by someone else. Reload to see the outcome.";
    if (e.status === 403) return "You do not have permission to do this.";
    return e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

export function ErrorBox({ error, title }: { error: unknown; title?: string }) {
  if (!error) return null;
  return (
    <div className="alert alert-danger" role="alert">
      {title && <strong>{title} </strong>}
      {errorText(error)}
    </div>
  );
}

export function Loading({ label = "Loading" }: { label?: string }) {
  return <p className="muted" role="status" aria-live="polite">{label}…</p>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function ConfidenceBadge({ value }: { value: Confidence }) {
  return <span className={`badge badge-conf-${value}`}>{value} confidence</span>;
}

export function Badge({ tone = "neutral", children }: { tone?: "neutral" | "danger" | "warn" | "ok" | "info"; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function fmtDate(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function fmtSeconds(s?: number): string {
  if (s === undefined) return "";
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, "0")}`;
}

export function pct(n: number): string {
  return `${Math.round(n * 1000) / 10}%`;
}

export function Bar({ value, max, label }: { value: number; max: number; label: string }) {
  const w = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  return (
    <div className="bar" role="img" aria-label={label}>
      <div className="bar-fill" style={{ width: `${w}%` }} />
    </div>
  );
}

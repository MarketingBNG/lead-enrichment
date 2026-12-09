import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertCircle, CheckCircle2, Inbox } from "lucide-react";
import { ApiError } from "./api";
import type { Confidence } from "./types";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Badge as UiBadge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/use-toast";
import { cn } from "@/lib/utils";

export interface Async<T> { data?: T; error?: unknown; loading: boolean; reload: () => void; /** Reload in the background: no loader, keeps the data if it fails. */ refresh: () => void }

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): Async<T> {
  const [state, setState] = useState<{ data?: T; error?: unknown; loading: boolean }>({ loading: true });
  const [tick, setTick] = useState(0);
  const quietRef = useRef(false);
  useEffect(() => {
    let alive = true;
    const quiet = quietRef.current; // a background refresh: no loader, and a failed try keeps the data on screen
    quietRef.current = false;
    if (!quiet) setState((s) => ({ ...s, loading: true, error: undefined }));
    fn().then(
      (data) => alive && setState({ data, loading: false }),
      (error) => alive && setState((s) => (quiet && s.data !== undefined ? s : { error, loading: false })),
    );
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const refresh = useCallback(() => { quietRef.current = true; setTick((t) => t + 1); }, []);
  return { ...state, reload, refresh };
}

export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    // A sentence from the server says what went wrong; a bare code ("forbidden", "not_found") does not, so say it plainly.
    const sentence = /\s/.test(e.message.trim());
    if (e.status === 401) return "Your sign-in has ended. Sign in again.";
    if (e.status === 403) return sentence ? e.message : "You do not have permission to do this. Ask a manager or an admin.";
    if (!sentence && e.status === 404) return "Not found: it may have been removed. Refresh the page.";
    if (!sentence && e.status >= 500) return "Something went wrong on the server. Try again in a minute, and tell an admin if it keeps happening.";
    return e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

/** Toast helpers: every async action reports success or failure. */
export function toastOk(title: string, description?: string) {
  toast({ variant: "success", title, description });
}
export function toastError(e: unknown, title = "Something went wrong") {
  toast({ variant: "destructive", title, description: errorText(e) });
}

export function ErrorBox({ error, title, onRetry }: { error: unknown; title?: string; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <Alert variant="destructive" className="my-3">
      <AlertCircle className="h-4 w-4" />
      <AlertDescription className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 leading-5">
        <span className="min-w-0 break-words">
          {title && <strong>{title} </strong>}
          {errorText(error)}
        </span>
        {onRetry && <Button type="button" size="sm" variant="outline" className="-mt-1 h-7 shrink-0 border-destructive/50 text-destructive" onClick={onRetry}>Try again</Button>}
      </AlertDescription>
    </Alert>
  );
}

/** Skeleton loading block; the label is announced to screen readers. */
export function Loading({ label = "Loading", rows = 4, variant = "rows" }: { label?: string; rows?: number; variant?: "rows" | "cards" | "stats" }) {
  if (variant === "cards" || variant === "stats") {
    return (
      <div role="status" aria-live="polite" className="space-y-4 py-2">
        <span className="sr-only">{label}…</span>
        {variant === "stats" && (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-20" />)}
          </div>
        )}
        {Array.from({ length: variant === "stats" ? 2 : 3 }, (_, i) => <Skeleton key={i} className="h-40" />)}
      </div>
    );
  }
  return (
    <div role="status" aria-live="polite" className="space-y-2 py-2">
      <span className="sr-only">{label}…</span>
      {Array.from({ length: rows }, (_, i) => <Skeleton key={i} className={cn("h-9", i % 2 ? "w-11/12" : "w-full")} />)}
    </div>
  );
}

/** First-load placeholder shaped like the real header + page, so nothing jumps when the session check finishes. */
export function ShellSkeleton({ label }: { label: string }) {
  return (
    <div className="flex min-h-screen flex-col overflow-x-clip">
      <div className="border-b bg-background/90" aria-hidden="true">
        <div className="mx-auto flex h-14 w-full max-w-[1920px] items-center gap-6 px-4 md:px-6 xl:px-10">
          <Skeleton className="h-8 w-8 rounded-md xl:hidden" />
          <Skeleton className="h-6 w-24" />
          <div className="hidden items-center gap-2 xl:flex">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-7 w-20 rounded-full" />)}</div>
          <Skeleton className="ml-auto h-8 w-8 rounded-full" />
        </div>
      </div>
      <main className="mx-auto w-full max-w-[1920px] px-4 pb-12 pt-6 md:px-6 xl:px-10"><Loading label={label} variant="stats" /></main>
    </div>
  );
}

/** Empty state. tone="good" is for "nothing to do" (good news); action says what to do next. */
export function Empty({ children, className, tone = "neutral", action }: { children: ReactNode; className?: string; tone?: "neutral" | "good"; action?: ReactNode }) {
  const good = tone === "good";
  const Icon = good ? CheckCircle2 : Inbox;
  return (
    <div className={cn("flex flex-col items-center gap-2 rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground", good && "border-success/40 bg-success/5", className)}>
      <Icon className={cn("h-5 w-5", good && "text-success")} aria-hidden="true" />
      <div className={cn(good && "font-medium text-foreground")}>{children}</div>
      {action && <div className="mt-1 flex flex-wrap items-center justify-center gap-2">{action}</div>}
    </div>
  );
}

export type Tone = "neutral" | "danger" | "warn" | "ok" | "info";
const TONE: Record<Tone, "secondary" | "destructive" | "warning" | "success" | "info"> = {
  neutral: "secondary", danger: "destructive", warn: "warning", ok: "success", info: "info",
};

export function Badge({ tone = "neutral", children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return <UiBadge variant={TONE[tone]} className={className}>{children}</UiBadge>;
}

export function ConfidenceBadge({ value, label }: { value: Confidence; label?: string }) {
  const tone: Tone = value === "high" ? "ok" : value === "medium" ? "warn" : "danger";
  return <Badge tone={tone}>{label ? `${label} · ${value} confidence` : `${value} confidence`}</Badge>;
}

export function PageHeader({ id, title, children, before }: { id: string; title: ReactNode; children?: ReactNode; before?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        {before}
        <h1 id={id} className="text-2xl font-semibold tracking-tight">{title}</h1>
      </div>
      {children && <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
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
    <div className="h-2.5 min-w-[60px] overflow-hidden rounded-full bg-muted" role="img" aria-label={label}>
      <div className="h-full rounded-full bg-primary" style={{ width: `${w}%` }} />
    </div>
  );
}

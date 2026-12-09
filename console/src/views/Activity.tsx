"use client";
/** Activity (managers and ops admins): everything people, API keys, Sales OS itself and webhooks changed, newest first. */
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { useRoute } from "../router";
import { InternalLink } from "../leadLinks";
import { reasonShort, uniqReasons } from "./Leads";
import type { ActivityItem, ActivityPerson } from "../types";
import { Badge, Empty, ErrorBox, Loading, PageHeader, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const WHAT: Array<[string, string]> = [
  ["all", "Everything"], ["user", "Changes by people"], ["system", "Done by Sales OS itself"], ["api_key", "API keys"],
  ["webhook", "Webhooks"], ["session", "Opened Sales OS / signed out"], ["failed", "Failed only"],
];
const PERIODS: Array<[string, string]> = [["1", "Today"], ["7", "Last 7 days"], ["30", "Last 30 days"], ["90", "Last 90 days"]];
const ANY = "all";

// All times are India time, whatever the viewer's computer says.
const TZ = "Asia/Kolkata";
const IST_MS = 330 * 60_000;
const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { timeStyle: "short", timeZone: TZ });
const dayKey = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "short", year: "numeric", timeZone: TZ });
/** Date and time in India time, for the lead card. */
export const fmtIst = (iso: string) => new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: TZ });

/** The start of the period: India midnight, today minus (days - 1). */
function periodFrom(days: string): string {
  const ist = new Date(Date.now() + IST_MS);
  const midnight = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - (Number(days) - 1) * 86_400_000;
  return new Date(midnight - IST_MS).toISOString();
}

/** Who did it, in plain words. */
export function actorLabel(i: Pick<ActivityItem, "actorType" | "actorId" | "actorName">): string {
  if (i.actorType === "system") return "Sales OS";
  if (i.actorType === "webhook") return `${(i.actorName ?? i.actorId).replace(/^./, (c) => c.toUpperCase())} (webhook)`;
  if (i.actorType === "api_key") return `${i.actorName ?? i.actorId} (API key)`;
  return i.actorName ?? i.actorId;
}

/** What happened. Held research uses the same reason words as the Leads and Held pages ("Role unknown", "Wrong website"). */
export function activityText(i: Pick<ActivityItem, "action" | "label" | "details">): string {
  const reasons = i.details?.reasons;
  if (i.action === "research.held" && Array.isArray(reasons) && reasons.length && reasons.every((r) => typeof r === "string")) {
    return `Research held: ${uniqReasons((reasons as string[]).map((r) => r.replace(/^gate:(?!not_job_seeker)/, ""))).map(reasonShort).join(", ")}`;
  }
  return i.label;
}

const SYSTEM_NAMES: Record<string, string> = { allocation: "Sales OS: allocation", research: "Sales OS: research", "old-lead-moves": "Sales OS: old-lead moves" };
/** The name in the person filter. */
function personLabel(p: Pick<ActivityPerson, "actorType" | "actorId" | "actorName">): string {
  if (p.actorType === "system") return SYSTEM_NAMES[p.actorId] ?? `Sales OS: ${p.actorId}`;
  if (p.actorType === "user") return p.actorName ?? p.actorId;
  return actorLabel(p);
}

const plain = (v: unknown): string => {
  if (v === null || v === undefined || v === "") return "none";
  if (typeof v === "object") return Object.entries(v as Record<string, unknown>).map(([k, x]) => `${k.replace(/_/g, " ")}: ${plain(x)}`).join(", ");
  return String(v);
};
/** A detail value in plain words: a list is one item per line, an object is "key: value" lines. */
const short = (v: unknown): string => {
  if (Array.isArray(v)) return v.length === 0 ? "none" : v.map(plain).join("\n");
  if (v && typeof v === "object") return Object.entries(v as Record<string, unknown>).map(([k, x]) => `${k.replace(/_/g, " ")}: ${plain(x)}`).join("\n") || "none";
  return plain(v);
};

const FAIL_WORDS: Record<string, string> = {
  stale_config: "the rules were changed by someone else first",
  invalid_config: "the rules were not valid",
  forbidden: "not allowed",
  not_found: "not found",
  unauthorized: "not signed in",
};
/** Why a row failed, in plain words (empty when the row carries no reason). */
export function failReason(i: Pick<ActivityItem, "details">): string {
  const d = i.details ?? {};
  const raw = d.error ?? d.refused;
  if (raw === undefined || raw === null || raw === "") return "";
  // A known code in plain words; another code ("invalid_status") at least without underscores; a message as given.
  if (typeof raw === "string") return FAIL_WORDS[raw] ?? (/^[a-z0-9_]+$/.test(raw) ? raw.replace(/_/g, " ") : raw);
  return short(raw).replace(/\n/g, "; ");
}
/** The red badge: "Failed (409)". */
export function FailedBadge({ i }: { i: Pick<ActivityItem, "status" | "details"> }) {
  return <span title={i.status ? `Error code ${i.status}` : undefined}><Badge tone="danger">Failed</Badge></span>;
}

/** The details as plain "key: value" pairs. */
export function DetailsLine({ details }: { details: Record<string, unknown> | null }) {
  // Empty values (e.g. "changed: []" on a save with no change) would only open an empty list.
  const pairs = Object.entries(details ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0));
  if (pairs.length === 0) return null;
  return (
    <details className="mt-1 text-xs text-muted-foreground">
      <summary className="cursor-pointer hover:text-foreground">Details</summary>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
        {pairs.map(([k, v]) => (<div key={k} className="contents"><dt className="font-medium">{k.replace(/_/g, " ")}</dt><dd className="min-w-0 whitespace-pre-wrap break-words">{short(v)}</dd></div>))}
      </dl>
    </details>
  );
}

function Row({ i }: { i: ActivityItem }) {
  const why = i.ok ? "" : failReason(i);
  return (
    <li className="px-3 py-2 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <span className="order-1 w-16 shrink-0 text-xs tabular-nums text-muted-foreground">{fmtTime(i.at)}</span>
        <span className="order-3 w-full min-w-0 break-words [overflow-wrap:anywhere] sm:order-2 sm:w-auto sm:flex-1">
          <span className="font-medium">{actorLabel(i)}:</span> {activityText(i)}
          {i.recordType === "lead" && i.recordId && (
            <> · <InternalLink to={`/leads/${encodeURIComponent(i.recordId)}`} className="underline decoration-dotted underline-offset-4 hover:decoration-solid">{i.recordName ?? "Lead"}</InternalLink></>
          )}
          {i.recordType !== "lead" && i.recordName && <span className="text-muted-foreground"> · {i.recordName}</span>}
          {why && <span className="text-destructive"> · {why}</span>}
        </span>
        {!i.ok && <span className="order-2 ml-auto sm:order-3 sm:ml-0"><FailedBadge i={i} /></span>}
      </div>
      <div className="sm:pl-[4.75rem]"><DetailsLine details={i.details} /></div>
    </li>
  );
}

export function ActivityPage() {
  const q0 = useRoute().query;
  const [person, setPerson] = useState(q0.get("actor") ?? ANY);
  const [what, setWhat] = useState(q0.get("what") ?? ANY);
  const [period, setPeriod] = useState(q0.get("days") ?? "7");
  const [search, setSearch] = useState(q0.get("q") ?? "");
  const [term, setTerm] = useState(search.trim()); // the search that is applied (after a short pause)
  useEffect(() => { const h = setTimeout(() => setTerm(search.trim()), 350); return () => clearTimeout(h); }, [search]);

  const people = useAsync(() => api.activity.people(90).then((r) => r.people), []);
  const [items, setItems] = useState<ActivityItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [state, setState] = useState<{ loading: boolean; more: boolean; error?: unknown }>({ loading: true, more: false });
  const gen = useRef(0);

  const params = useMemo(() => {
    const p: Parameters<typeof api.activity.list>[0] = { from: periodFrom(period), limit: 50 };
    if (person !== ANY) p.actor = person;
    if (what === "failed") p.failed = "1";
    else if (what === "session") p.action = "session.";
    else if (what !== ANY) p.type = what;
    if (term) p.q = term;
    return p;
  }, [person, what, period, term]);

  const load = (before?: string) => {
    const g = ++gen.current;
    setState({ loading: !before, more: !!before });
    api.activity.list(before ? { ...params, before } : params).then(
      (r) => { if (g !== gen.current) return; setItems((old) => before ? [...old, ...r.items] : r.items); setNext(r.next); setState({ loading: false, more: false }); },
      (error) => { if (g === gen.current) setState({ loading: false, more: false, error }); },
    );
  };
  useEffect(() => { setItems([]); setNext(null); load(); }, [params]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the filters in the address, like Leads.
  useEffect(() => {
    try {
      const u = new URL(window.location.href);
      const before = u.search;
      for (const k of ["actor", "what", "days", "q"]) u.searchParams.delete(k);
      if (person !== ANY) u.searchParams.set("actor", person);
      if (what !== ANY) u.searchParams.set("what", what);
      if (period !== "7") u.searchParams.set("days", period);
      if (term) u.searchParams.set("q", term);
      if (u.search !== before) window.history.replaceState(window.history.state, "", u.pathname + u.search + u.hash);
    } catch { /* address bar sync is a convenience only */ }
  }, [person, what, period, term]);

  const groups = useMemo(() => {
    const out: Array<{ day: string; rows: ActivityItem[] }> = [];
    for (const i of items) {
      const k = dayKey(i.at);
      const last = out[out.length - 1];
      if (last && last.day === k) last.rows.push(i); else out.push({ day: k, rows: [i] });
    }
    return out;
  }, [items]);

  const list: ActivityPerson[] = people.data ?? [];
  const inList = list.some((p) => p.actorId === person);
  const filtered = person !== ANY || what !== ANY || term !== "";

  return (
    <div>
      <PageHeader id="activity-h" title="Activity" />
      <p className="mb-3 max-w-prose text-sm text-muted-foreground">Every change made by a person or API key, everything Sales OS did by itself, every webhook call, and when people opened Sales OS or signed out. Looking at pages is not logged. Times are India time.</p>
      <div className="mb-4 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Select value={person} onValueChange={setPerson}>
          <SelectTrigger aria-label="Person"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY}>Everyone</SelectItem>
            {person !== ANY && !inList && <SelectItem value={person}>{people.data ? person : "..."}</SelectItem>}
            {list.map((p) => <SelectItem key={`${p.actorType}:${p.actorId}`} value={p.actorId}>{personLabel(p)} ({p.count})</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={what} onValueChange={setWhat}>
          <SelectTrigger aria-label="Type of activity"><SelectValue /></SelectTrigger>
          <SelectContent>{WHAT.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}</SelectContent>
        </Select>
        <Select value={period} onValueChange={setPeriod}>
          <SelectTrigger aria-label="Period"><SelectValue /></SelectTrigger>
          <SelectContent>{PERIODS.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}</SelectContent>
        </Select>
        <Input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search lead, action or person" aria-label="Search activity" />
      </div>
      <ErrorBox error={state.error} onRetry={() => load()} />
      {state.loading && items.length === 0 ? <Loading variant="cards" label="Loading activity" /> : state.error && items.length === 0 ? null : groups.length === 0 ? (
        <Empty>{filtered ? "Nothing matches these filters." : "No activity in this period."}</Empty>
      ) : (
        <div className="flex flex-col gap-4">
          {groups.map((g) => (
            <section key={g.day} aria-label={g.day}>
              <h2 className="mb-1 text-sm font-semibold">{g.day}</h2>
              <Card className="overflow-hidden"><ul className="divide-y">{g.rows.map((i) => <Row key={i.id} i={i} />)}</ul></Card>
            </section>
          ))}
          {next && (
            <div className="flex justify-center">
              <Button variant="outline" disabled={state.more} onClick={() => load(next)}>{state.more ? "Loading..." : "Load more"}</Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

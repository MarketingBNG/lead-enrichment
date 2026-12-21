"use client";
/**
 * Departments board (admins): departments with a head, managers and members; "No department" and "Admins" cards.
 * Search, tick several people and move them together, "Also add to…" (one person in several departments), or drag one person onto a section.
 * Only people who have signed in to Sales OS are listed. A manager placed in a department sees and manages only its leads and people.
 */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Crown, Timer, GripVertical, Pencil, Plus, Search, ShieldCheck, Trash2, UserCog, Users, X } from "lucide-react";
import { api } from "../api";
import { alloc } from "../allocation";
import type { Department, DepartmentsBoard, DeptPlace } from "../types";
import { ErrorBox, Loading, toastError, toastOk, useAsync } from "../ui";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type Person = DepartmentsBoard["people"][number];
type Target = { departmentId: string; as: DeptPlace } | null;
type Mode = "move" | "add" | "remove";
const PLACE_LABEL: Record<DeptPlace, string> = { head: "Head", manager: "Manager", member: "Member" };
const targetKey = (t: Target) => (t ? `${t.departmentId}|${t.as}` : "none");
const PLACES = ["head", "manager", "member"] as const;

export function DepartmentsBoard() {
  const b = useAsync(() => api.departments(), []);
  const tb = useAsync(() => alloc.board(), []);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [bulkTo, setBulkTo] = useState("");
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState<Department | null>(null);

  const run = async (f: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try { await f(); if (ok) toastOk(ok); b.reload(); return true; }
    catch (e) { toastError(e); return false; }
    finally { setBusy(false); }
  };
  // Per-department call timers (same switch as Allocation). Only possible while the company-wide timers are paused.
  const flipTimers = async (x: Department, turnOn: boolean) => {
    if (turnOn && !window.confirm(`Start call timers for ${x.name}, new leads only?

Only leads given to ${x.name}'s people from now on get timers. Leads they already hold keep no timer. Every other department stays paused.`)) return;
    setBusy(true);
    try { await alloc.setDeptTimers(x.id, turnOn); toastOk(turnOn ? `Call timers on for ${x.name} (new leads)` : `Call timers paused for ${x.name}`); tb.reload(); }
    catch (e) { toastError(e, "Could not change the call timers"); } finally { setBusy(false); }
  };
  const TimerButton = ({ x }: { x: Department }) => {
    if (!tb.data) return null;
    const st = tb.data.deptTimers?.[x.id];
    if (!tb.data.timersPaused) return <span className="inline-flex h-7 items-center gap-1 rounded-full bg-success/10 px-2 text-xs font-medium text-success" title="Call timers are running for every department (Allocation)"><Timer className="h-3.5 w-3.5" aria-hidden="true" />Timers on</span>;
    return (
      <button type="button" disabled={busy} onClick={() => void flipTimers(x, !st)} aria-pressed={!!st}
        title={st ? `On for new leads since ${new Date(st.from).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })} by ${st.by}. Click to pause.` : "Paused. Click to start timers for new leads."}
        className={cn("inline-flex h-7 items-center gap-1 rounded-full border px-2 text-xs font-medium transition-colors disabled:opacity-50",
          st ? "border-success/40 bg-success/10 text-success hover:bg-success/20" : "text-muted-foreground hover:bg-muted")}>
        <Timer className="h-3.5 w-3.5" aria-hidden="true" />{st ? "Timers on" : "Timers paused"}
      </button>
    );
  };
  const place = (emails: string[], to: Target, mode: Mode, ok?: string) => run(() => api.placePerson(emails, to, mode), ok);

  const d = b.data;
  // Menu entries: "No department" (out of every department), then move-to and also-add-to for each department and place.
  const actions = useMemo(() => {
    if (!d) return [] as Array<{ key: string; label: string; to: Target; mode: Mode; group: string }>;
    return [
      { key: "none", label: "No department (out of every department)", to: null, mode: "move" as Mode, group: "" },
      ...d.departments.flatMap((x) => PLACES.map((as) => ({ key: `move|${x.id}|${as}`, label: `${x.name}: ${PLACE_LABEL[as]}`, to: { departmentId: x.id, as }, mode: "move" as Mode, group: "Move to (leaves other departments)" }))),
      ...(d.departments.length > 1 ? d.departments.flatMap((x) => PLACES.map((as) => ({ key: `add|${x.id}|${as}`, label: `${x.name}: ${PLACE_LABEL[as]}`, to: { departmentId: x.id, as }, mode: "add" as Mode, group: "Also add to (keeps other departments)" }))) : []),
    ];
  }, [d]);

  // Smooth moves: each person row and department card glides from where it was to where it is now (FLIP), new ones fade in.
  const boardRef = useRef<HTMLDivElement>(null);
  const prevPos = useRef(new Map<string, { x: number; y: number }>());
  useLayoutEffect(() => {
    const root = boardRef.current;
    if (!root) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const first = prevPos.current.size === 0;
    const next = new Map<string, { x: number; y: number }>();
    root.querySelectorAll<HTMLElement>("[data-flip]").forEach((el) => {
      const k = el.dataset.flip!;
      if (next.has(k)) return; // a person in several departments: animate the first copy only
      const r = el.getBoundingClientRect();
      const pos = { x: r.left + window.scrollX, y: r.top + window.scrollY };
      next.set(k, pos);
      if (reduce || first) return;
      const old = prevPos.current.get(k);
      if (!old) { el.animate([{ opacity: 0, transform: "scale(0.96)" }, { opacity: 1, transform: "none" }], { duration: 220, easing: "ease-out" }); return; }
      const dx = old.x - pos.x, dy = old.y - pos.y;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
      el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 340, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
    });
    prevPos.current = next;
  });

  if (b.loading && !d) return <Loading label="Loading departments" rows={3} />;
  if (!d) return <ErrorBox error={b.error} onRetry={b.reload} />;
  const placed = new Set(d.departments.flatMap((x) => [x.head, ...x.managers, ...x.members].filter(Boolean) as string[]));
  const byEmail = new Map(d.people.map((p) => [p.email, p]));
  const person = (email: string): Person => byEmail.get(email) ?? { email, name: null, role: "salesperson" };
  const needle = q.trim().toLowerCase();
  const hit = (email: string) => !needle || email.includes(needle) || (person(email).name ?? "").toLowerCase().includes(needle);
  const admins = d.people.filter((p) => p.role === "ops_admin" && !placed.has(p.email) && hit(p.email));
  const loose = d.people.filter((p) => p.role !== "ops_admin" && !placed.has(p.email) && hit(p.email));
  const deptCount = (email: string) => d.departments.filter((x) => x.head === email || x.managers.includes(email) || x.members.includes(email)).length;
  const toggle = (email: string) => setPicked((s) => { const n = new Set(s); if (n.has(email)) n.delete(email); else n.add(email); return n; });
  const groups = [...new Set(actions.map((a) => a.group))];

  const ActionSelect = ({ label, at, onPick, className }: { label: string; at?: { departmentId: string } | null; onPick: (a: (typeof actions)[number] | { key: "remove"; to: Target; mode: Mode }) => void; className?: string }) => (
    <span className={cn("relative inline-flex shrink-0", className)}>
    <select aria-label={label} disabled={busy} value="" onChange={(e) => {
      const v = e.target.value;
      if (v === "remove" && at) onPick({ key: "remove", to: { departmentId: at.departmentId, as: "member" }, mode: "remove" });
      else { const a = actions.find((x) => x.key === v); if (a) onPick(a); }
    }} className="h-7 w-full cursor-pointer appearance-none rounded-md border bg-background pl-1.5 pr-5 text-xs text-foreground transition-colors hover:bg-muted disabled:opacity-50">
      <option value="" disabled>Move…</option>
      {at && <option value="remove">Remove from this department</option>}
      {groups.map((g) => g ? <optgroup key={g} label={g}>{actions.filter((a) => a.group === g).map((a) => <option key={a.key} value={a.key}>{a.label}</option>)}</optgroup>
        : actions.filter((a) => !a.group).map((a) => <option key={a.key} value={a.key}>{a.label}</option>))}
    </select>
    <ChevronDown className="pointer-events-none absolute right-1 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
    </span>
  );

  const drop = (t: Target) => ({
    onDragOver: (e: React.DragEvent) => { if (dragging) { e.preventDefault(); setOver(targetKey(t)); } },
    onDragLeave: () => setOver((o) => (o === targetKey(t) ? null : o)),
    onDrop: (e: React.DragEvent) => { e.preventDefault(); const em = e.dataTransfer.getData("text/plain") || dragging; setOver(null); setDragging(null); if (em) void place([em], t, "move"); },
  });
  const Row = ({ p, at }: { p: Person; at: Target }) => {
    const n = deptCount(p.email);
    return (
      <li data-flip={p.email} draggable onDragStart={(e) => { e.dataTransfer.setData("text/plain", p.email); e.dataTransfer.effectAllowed = "move"; setDragging(p.email); }} onDragEnd={() => { setDragging(null); setOver(null); }}
        className={cn("flex items-center gap-1.5 rounded-md border bg-background px-1.5 py-1 transition-[opacity,background-color,border-color,box-shadow] duration-200 hover:shadow-sm", dragging === p.email && "opacity-50", picked.has(p.email) && "border-primary/60 bg-primary/5")}>
        <input type="checkbox" className="h-3.5 w-3.5 shrink-0 accent-primary" aria-label={`Select ${p.name ?? p.email}`} checked={picked.has(p.email)} onChange={() => toggle(p.email)} />
        <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 flex-1 leading-tight">
          <div className="truncate text-sm" title={`${p.name ?? ""} ${p.email}`}>
            <span className="font-medium">{p.name ?? p.email.split("@")[0]}</span>
            <span className="ml-1.5 text-xs text-muted-foreground">{p.email}</span>
            {p.role === "ops_admin" && <span className="ml-1 text-xs text-muted-foreground">(admin)</span>}
            {n > 1 && <span className="ml-1 rounded bg-muted px-1 text-[10px] text-muted-foreground" title="In more than one department">{n} depts</span>}
          </div>
          {at && at.as !== "member" && p.role === "salesperson" && <div className="text-xs text-warning" title="Their role is Salesperson, so they see only their own leads. Make them a Manager in People to see the department.">Salesperson role: sees own leads only</div>}
        </div>
        <ActionSelect label={`Move ${p.name ?? p.email}`} at={at} className="w-20" onPick={(a) => { if (a.key !== targetKey(at)) void place([p.email], a.to, a.mode); }} />
      </li>
    );
  };
  const Section = ({ icon: Icon, title, emails, t }: { icon: typeof Crown; title: string; emails: string[]; t: Target }) => {
    const shown = emails.filter(hit);
    return (
      <div {...drop(t)} className={cn("rounded-lg p-1 transition-colors", over === targetKey(t) && "bg-primary/10 ring-2 ring-primary/40")}>
        <div className="mb-1 flex items-center gap-1.5 px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground"><Icon className="h-3.5 w-3.5" aria-hidden="true" />{title} <span className="font-normal normal-case">({emails.length})</span></div>
        {shown.length ? <ul className="space-y-1">{shown.map((e) => <Row key={e} p={person(e)} at={t} />)}</ul>
          : <p className="rounded-md border border-dashed px-2 py-1.5 text-center text-xs text-muted-foreground">{dragging ? "Drop here" : emails.length ? "No match" : "Nobody yet"}</p>}
      </div>
    );
  };
  const bulk = actions.find((a) => a.key === bulkTo);

  return (
    <section aria-labelledby="dept-h" className="mb-8">
      <h2 id="dept-h" className="mb-1 text-lg font-semibold tracking-tight">Departments</h2>
      <p className="mb-3 text-sm text-muted-foreground">Only people who have signed in to Sales OS are listed. Tick people to move several at once, or use each person's "Move…" menu. "Also add to" puts someone in more than one department. A manager placed in a department sees and manages only its leads and people; managers in no department and admins see everything.</p>
      {d.unreadable && (
        <p role="alert" className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          The saved departments could not be read, so department managers are refused for now. Set the departments up again here: the first change saves a fresh board.
        </p>
      )}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void run(() => api.addDepartment(name), `Added ${name.trim()}`).then((ok) => ok && setName("")); }}>
          <Input aria-label="New department name" className="h-9 w-56" placeholder="New department, e.g. CFO 3" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
          <Button type="submit" size="sm" disabled={busy || !name.trim()}><Plus /> Add</Button>
        </form>
        <div className="relative ml-auto">
          <Search className="pointer-events-none absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <Input aria-label="Search people" className="h-9 w-64 pl-8" placeholder="Search name or email" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>
      {picked.size > 0 && (
        <div className="sticky top-16 z-10 mb-3 flex flex-wrap items-center gap-2 rounded-lg border bg-card px-3 py-2 shadow-sm">
          <span className="text-sm font-medium">{picked.size} selected</span>
          <select aria-label="Move selected people to" className="h-8 rounded-md border bg-background px-2 text-sm" value={bulkTo} onChange={(e) => setBulkTo(e.target.value)}>
            <option value="">Choose where…</option>
            {groups.map((g) => g ? <optgroup key={g} label={g}>{actions.filter((a) => a.group === g).map((a) => <option key={a.key} value={a.key}>{a.label}</option>)}</optgroup>
              : actions.filter((a) => !a.group).map((a) => <option key={a.key} value={a.key}>{a.label}</option>))}
          </select>
          <Button size="sm" disabled={busy || !bulk} onClick={() => { if (bulk) void place([...picked], bulk.to, bulk.mode, `Moved ${picked.size} ${picked.size === 1 ? "person" : "people"}`).then((ok) => { if (ok) { setPicked(new Set()); setBulkTo(""); } }); }}>Apply</Button>
          <Button size="sm" variant="ghost" onClick={() => { setPicked(new Set()); setBulkTo(""); }}><X /> Clear</Button>
        </div>
      )}
      <div ref={boardRef} className="gap-3 sm:columns-2 xl:columns-3 [&>*]:mb-3 [&>*]:break-inside-avoid">
        <div className="rounded-xl border bg-muted/30 p-2.5 transition-shadow" {...drop(null)}>
          <div className="mb-1.5 flex items-baseline justify-between gap-2">
            <div><div className="font-semibold">No department</div><div className="text-xs text-muted-foreground">Signed in, not in any department yet.</div></div>
            {loose.length > 0 && <button type="button" className="text-xs text-primary hover:underline" onClick={() => setPicked((s) => new Set([...s, ...loose.map((p) => p.email)]))}>Select all {loose.length}</button>}
          </div>
          <div className={cn("max-h-[60vh] overflow-y-auto rounded-lg p-0.5", over === "none" && "bg-primary/10 ring-2 ring-primary/40")}>
            {loose.length ? <ul className="space-y-1">{loose.map((p) => <Row key={p.email} p={p} at={null} />)}</ul> : <p className="px-1 text-xs text-muted-foreground">{needle ? "No match." : "Everyone is in a department."}</p>}
          </div>
        </div>
        <div className="rounded-xl border bg-card p-2.5 shadow-sm">
          <div className="mb-1.5"><div className="flex items-center gap-1.5 font-semibold"><ShieldCheck className="h-4 w-4" aria-hidden="true" />Admins</div><div className="text-xs text-muted-foreground">See everything. Change roles in People above.</div></div>
          {admins.length ? <ul className="space-y-1">{admins.map((p) => <Row key={p.email} p={p} at={null} />)}</ul> : <p className="px-1 text-xs text-muted-foreground">{needle ? "No match." : "Every admin is in a department."}</p>}
        </div>
        {d.departments.map((x) => (
          <div key={x.id} className="rounded-xl border bg-card p-2.5 shadow-sm transition-shadow hover:shadow-md">
            <div className="mb-1.5 flex items-start justify-between gap-2">
              {renaming?.id === x.id ? (
                <form className="flex flex-1 gap-1.5" onSubmit={(e) => { e.preventDefault(); void run(() => api.renameDepartment(x.id, renaming.name), "Renamed").then((ok) => ok && setRenaming(null)); }}>
                  <Input autoFocus aria-label="Department name" className="h-8" value={renaming.name} maxLength={60} onChange={(e) => setRenaming({ id: x.id, name: e.target.value })} />
                  <Button size="sm" type="submit" disabled={busy || !renaming.name.trim()}>Save</Button>
                  <Button size="sm" type="button" variant="ghost" onClick={() => setRenaming(null)}>Cancel</Button>
                </form>
              ) : (
                <>
                  <div className="min-w-0"><div className="truncate font-semibold">{x.name}</div><div className="text-xs text-muted-foreground">{[x.head, ...x.managers, ...x.members].filter(Boolean).length} people</div></div>
                  <div className="flex shrink-0 items-center gap-1">
                    <TimerButton x={x} />
                    <Button size="icon" variant="ghost" className="h-8 w-8" aria-label={`Rename ${x.name}`} onClick={() => setRenaming({ id: x.id, name: x.name })}><Pencil className="h-4 w-4" /></Button>
                    <Button size="icon" variant="ghost" className="h-8 w-8 text-destructive" aria-label={`Delete ${x.name}`} onClick={() => setDeleting(x)}><Trash2 className="h-4 w-4" /></Button>
                  </div>
                </>
              )}
            </div>
            <div className="space-y-1.5">
              <Section icon={Crown} title="Head" emails={x.head ? [x.head] : []} t={{ departmentId: x.id, as: "head" }} />
              <Section icon={UserCog} title="Managers" emails={x.managers} t={{ departmentId: x.id, as: "manager" }} />
              <Section icon={Users} title="Members" emails={x.members} t={{ departmentId: x.id, as: "member" }} />
            </div>
          </div>
        ))}
      </div>
      <ConfirmDialog open={deleting !== null} onOpenChange={(o) => { if (!o) setDeleting(null); }} destructive title={`Delete ${deleting?.name ?? ""}?`} confirmLabel="Delete"
        description="Its people leave this department (people in no other department go to No department). Its head and managers will then see every department's leads, unless they are in another department. Nobody is removed from Sales OS." onConfirm={() => { if (deleting) void run(() => api.deleteDepartment(deleting.id), `Deleted ${deleting.name}`); }} />
    </section>
  );
}

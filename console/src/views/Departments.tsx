"use client";
/**
 * Departments board (admins): departments with a head, managers and members; "No department" and "Admins" cards.
 * Move people with the "Move to…" menu or by dragging them onto a section. A manager placed in a department sees and manages only that department.
 */
import { useState } from "react";
import { Crown, GripVertical, Pencil, Plus, ShieldCheck, Trash2, UserCog, Users } from "lucide-react";
import { api } from "../api";
import type { Department, DepartmentsBoard, DeptPlace } from "../types";
import { ErrorBox, Loading, toastError, toastOk, useAsync } from "../ui";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type Person = DepartmentsBoard["people"][number];
type Target = { departmentId: string; as: DeptPlace } | null;
const PLACE_LABEL: Record<DeptPlace, string> = { head: "Head", manager: "Manager", member: "Member" };
const targetKey = (t: Target) => (t ? `${t.departmentId}|${t.as}` : "none");

export function DepartmentsBoard() {
  const b = useAsync(() => api.departments(), []);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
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
  const move = (email: string, to: Target) => void run(() => api.placePerson(email, to));

  if (b.loading && !b.data) return <Loading label="Loading departments" rows={3} />;
  if (!b.data) return <ErrorBox error={b.error} onRetry={b.reload} />;
  const d = b.data;
  const placed = new Set(d.departments.flatMap((x) => [x.head, ...x.managers, ...x.members].filter(Boolean) as string[]));
  const byEmail = new Map(d.people.map((p) => [p.email, p]));
  const person = (email: string): Person => byEmail.get(email) ?? { email, name: null, role: "salesperson" };
  const admins = d.people.filter((p) => p.role === "ops_admin" && !placed.has(p.email));
  const loose = d.people.filter((p) => p.role !== "ops_admin" && !placed.has(p.email));
  const options: Array<{ key: string; label: string; to: Target }> = [
    { key: "none", label: "No department", to: null },
    ...d.departments.flatMap((x) => (["head", "manager", "member"] as const).map((as) => ({ key: targetKey({ departmentId: x.id, as }), label: `${x.name}: ${PLACE_LABEL[as]}`, to: { departmentId: x.id, as } }))),
  ];

  const drop = (t: Target) => ({
    onDragOver: (e: React.DragEvent) => { if (dragging) { e.preventDefault(); setOver(targetKey(t)); } },
    onDragLeave: () => setOver((o) => (o === targetKey(t) ? null : o)),
    onDrop: (e: React.DragEvent) => { e.preventDefault(); const em = e.dataTransfer.getData("text/plain") || dragging; setOver(null); setDragging(null); if (em) move(em, t); },
  });
  const Row = ({ p, at }: { p: Person; at: Target }) => (
    <li draggable onDragStart={(e) => { e.dataTransfer.setData("text/plain", p.email); e.dataTransfer.effectAllowed = "move"; setDragging(p.email); }} onDragEnd={() => { setDragging(null); setOver(null); }}
      className={cn("flex items-center gap-2 rounded-lg border bg-background px-2 py-1.5 shadow-sm", dragging === p.email && "opacity-50")}>
      <GripVertical className="h-4 w-4 shrink-0 cursor-grab text-muted-foreground" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium" title={p.name ?? p.email}>{p.name ?? p.email.split("@")[0]}{p.role === "ops_admin" && <span className="ml-1.5 text-xs font-normal text-muted-foreground">(admin)</span>}</div>
        <div className="truncate text-xs text-muted-foreground" title={p.email}>{p.email}</div>
        {at && at.as !== "member" && p.role === "salesperson" && <div className="text-xs text-warning" title="Their role is Salesperson, so they see only their own leads. Make them a Manager in People to see the department.">Salesperson role: sees own leads only</div>}
      </div>
      <select aria-label={`Move ${p.name ?? p.email} to`} disabled={busy} value="" onChange={(e) => { const o = options.find((x) => x.key === e.target.value); if (o && o.key !== targetKey(at)) move(p.email, o.to); }}
        className="h-8 w-28 shrink-0 rounded-md border bg-background px-2 text-xs text-foreground">
        <option value="" disabled>Move to…</option>
        {options.filter((o) => o.key !== targetKey(at)).map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
      </select>
    </li>
  );
  const Section = ({ icon: Icon, title, emails, t }: { icon: typeof Crown; title: string; emails: string[]; t: Target }) => (
    <div {...drop(t)} className={cn("rounded-lg p-1 transition-colors", over === targetKey(t) && "bg-primary/10 ring-2 ring-primary/40")}>
      <div className="mb-1 flex items-center gap-1.5 px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground"><Icon className="h-3.5 w-3.5" aria-hidden="true" />{title}</div>
      {emails.length ? <ul className="space-y-1.5">{emails.map((e) => <Row key={e} p={person(e)} at={t} />)}</ul>
        : <p className="rounded-md border border-dashed px-2 py-2 text-center text-xs text-muted-foreground">{dragging ? "Drop here" : "Nobody yet"}</p>}
    </div>
  );

  return (
    <section aria-labelledby="dept-h" className="mb-8">
      <h2 id="dept-h" className="mb-1 text-lg font-semibold tracking-tight">Departments</h2>
      <p className="mb-3 text-sm text-muted-foreground">Group people into departments with a head, managers and members. Drag a person onto a section, or use "Move to…". A manager placed in a department sees and manages only that department's leads and people. Managers in no department and admins see everything.</p>
      {b.data?.unreadable && (
        <p role="alert" className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          The saved departments could not be read, so department managers are refused for now. Set the departments up again here: the first change saves a fresh board.
        </p>
      )}
      <form className="mb-4 flex max-w-md gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void run(() => api.addDepartment(name), `Added ${name.trim()}`).then((ok) => ok && setName("")); }}>
        <Input aria-label="New department name" placeholder="New department, e.g. CFO 3" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
        <Button type="submit" disabled={busy || !name.trim()}><Plus /> Add</Button>
      </form>
      <div className="grid items-start gap-4 sm:grid-cols-2 xl:grid-cols-3">
        <div className="rounded-xl border bg-muted/30 p-3" {...drop(null)}>
          <div className="mb-2"><div className="font-semibold">No department</div><div className="text-xs text-muted-foreground">Not in any department yet.</div></div>
          <div className={cn("rounded-lg p-1", over === "none" && "bg-primary/10 ring-2 ring-primary/40")}>
            {loose.length ? <ul className="space-y-1.5">{loose.map((p) => <Row key={p.email} p={p} at={null} />)}</ul> : <p className="px-1 text-xs text-muted-foreground">Everyone is in a department.</p>}
          </div>
        </div>
        <div className="rounded-xl border bg-card p-3 shadow-sm">
          <div className="mb-2"><div className="flex items-center gap-1.5 font-semibold"><ShieldCheck className="h-4 w-4" aria-hidden="true" />Admins</div><div className="text-xs text-muted-foreground">See everything. Change roles in People above.</div></div>
          {admins.length ? <ul className="space-y-1.5">{admins.map((p) => <Row key={p.email} p={p} at={null} />)}</ul> : <p className="px-1 text-xs text-muted-foreground">Every admin is in a department.</p>}
        </div>
        {d.departments.map((x) => (
          <div key={x.id} className="rounded-xl border bg-card p-3 shadow-sm">
            <div className="mb-2 flex items-start justify-between gap-2">
              {renaming?.id === x.id ? (
                <form className="flex flex-1 gap-1.5" onSubmit={(e) => { e.preventDefault(); void run(() => api.renameDepartment(x.id, renaming.name), "Renamed").then((ok) => ok && setRenaming(null)); }}>
                  <Input autoFocus aria-label="Department name" className="h-8" value={renaming.name} maxLength={60} onChange={(e) => setRenaming({ id: x.id, name: e.target.value })} />
                  <Button size="sm" type="submit" disabled={busy || !renaming.name.trim()}>Save</Button>
                  <Button size="sm" type="button" variant="ghost" onClick={() => setRenaming(null)}>Cancel</Button>
                </form>
              ) : (
                <>
                  <div className="min-w-0"><div className="truncate font-semibold">{x.name}</div><div className="text-xs text-muted-foreground">{[x.head, ...x.managers, ...x.members].filter(Boolean).length} people</div></div>
                  <div className="flex shrink-0">
                    <Button size="icon" variant="ghost" className="h-8 w-8" aria-label={`Rename ${x.name}`} onClick={() => setRenaming({ id: x.id, name: x.name })}><Pencil className="h-4 w-4" /></Button>
                    <Button size="icon" variant="ghost" className="h-8 w-8 text-destructive" aria-label={`Delete ${x.name}`} onClick={() => setDeleting(x)}><Trash2 className="h-4 w-4" /></Button>
                  </div>
                </>
              )}
            </div>
            <div className="space-y-2">
              <Section icon={Crown} title="Head" emails={x.head ? [x.head] : []} t={{ departmentId: x.id, as: "head" }} />
              <Section icon={UserCog} title="Managers" emails={x.managers} t={{ departmentId: x.id, as: "manager" }} />
              <Section icon={Users} title="Members" emails={x.members} t={{ departmentId: x.id, as: "member" }} />
            </div>
          </div>
        ))}
      </div>
      <ConfirmDialog open={deleting !== null} onOpenChange={(o) => { if (!o) setDeleting(null); }} destructive title={`Delete ${deleting?.name ?? ""}?`} confirmLabel="Delete"
        description="Its people move to No department. Its head and managers will then see every department's leads, as managers in no department do. Nobody is removed from Sales OS." onConfirm={() => { if (deleting) void run(() => api.deleteDepartment(deleting.id), `Deleted ${deleting.name}`); }} />
    </section>
  );
}

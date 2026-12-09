import { useState } from "react";
import { Loader2, Lock, MoreHorizontal, RefreshCw, UserPlus } from "lucide-react";
import { api } from "../api";
import type { Role } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

const ROLE_LABELS: Record<Role, string> = { salesperson: "Salesperson", manager: "Manager", ops_admin: "Admin" };
const ROLES = Object.keys(ROLE_LABELS) as Role[];

/** Ops-admin page: everyone who has signed in (plus pre-assigned emails) with an editable role. */
export function UsersPage({ embedded = false }: { embedded?: boolean } = {}) {
  const users = useAsync(() => api.adminUsers(), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>();
  const [msg, setMsg] = useState<string>();
  const [newEmail, setNewEmail] = useState("");
  const [newRole, setNewRole] = useState<Role>("salesperson");
  const [removing, setRemoving] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [changing, setChanging] = useState<{ email: string; role: Role } | null>(null);
  const refresh = () => { setErr(undefined); setMsg(undefined); users.reload(); };

  const save = async (email: string, role: Role) => {
    setBusy(email); setErr(undefined); setMsg(undefined);
    try {
      await api.setUserRole(email, role);
      const m = `${email} is now ${ROLE_LABELS[role]}.`;
      setMsg(m); toastOk("Role saved", m); users.reload(); return true;
    }
    catch (e) { setErr(e); toastError(e, "Could not save the role"); return false; }
    finally { setBusy(null); }
  };

  const remove = async (email: string) => {
    setBusy(email); setErr(undefined); setMsg(undefined);
    try { await api.removeUser(email); const m = `${email} was removed.`; setMsg(m); toastOk("User removed", m); users.reload(); }
    catch (e) { setErr(e); toastError(e, "Could not remove the user"); }
    finally { setBusy(null); }
  };

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const email = newEmail.trim().toLowerCase();
    if (email && (await save(email, newRole))) { setNewEmail(""); setAddOpen(false); }
  };
  const adding = busy !== null && busy === newEmail.trim().toLowerCase();

  return (
    <section aria-labelledby="users-h">
      {embedded ? (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 id="users-h" className="text-lg font-semibold tracking-tight">People</h2>
          <Button size="sm" onClick={() => setAddOpen(true)}><UserPlus /> Add user</Button>
        </div>
      ) : (
        <PageHeader id="users-h" title="Users">
          <Button size="sm" variant="outline" onClick={refresh} disabled={users.loading}>
            <RefreshCw className={users.loading ? "animate-spin" : undefined} /> Refresh
          </Button>
          <Button size="sm" onClick={() => setAddOpen(true)}><UserPlus /> Add user</Button>
        </PageHeader>
      )}
      <p className="mb-4 text-sm text-muted-foreground">Anyone with an allowed Google account can sign in as a salesperson. Set other roles here. Locked admins are set on the server. Removing someone blocks their sign-in until you add them back.</p>
      <ErrorBox error={users.error ?? err} onRetry={users.error ? refresh : undefined} />
      {msg && <p role="status" className="sr-only">{msg}</p>}
      {users.error ? null : users.loading && !users.data ? <Loading label="Loading users" /> : !users.data?.length ? <Empty>No users yet.</Empty> : (
        <Card className="overflow-hidden">
          <Table className="max-sm:block max-sm:[&_tbody]:block max-sm:[&_thead]:hidden">
            <TableHeader><TableRow><TableHead scope="col">User</TableHead><TableHead scope="col" className="hidden md:table-cell">Name</TableHead><TableHead scope="col" className="hidden sm:table-cell">Last seen</TableHead><TableHead scope="col">Role</TableHead></TableRow></TableHeader>
            <TableBody>
              {users.data.map((u) => (
                <TableRow key={u.email} className="[&>td]:align-middle max-sm:flex max-sm:flex-col max-sm:gap-1 max-sm:p-3">
                  <TableCell className="min-w-0 break-all max-sm:p-0">{u.email}{u.name && u.name !== u.email && <div className="text-xs text-muted-foreground md:hidden">{u.name}</div>}</TableCell>
                  <TableCell className="hidden md:table-cell">{u.name ?? <span className="text-muted-foreground">Not signed in yet</span>}</TableCell>
                  <TableCell className="hidden whitespace-nowrap sm:table-cell">{u.lastSeenAt ? fmtDate(u.lastSeenAt) : "—"}</TableCell>
                  <TableCell className="w-52 max-sm:w-full max-sm:p-0 max-sm:pt-1 sm:min-w-[12rem]">
                    {u.locked ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span tabIndex={0} className="inline-flex rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                            <Badge tone="neutral" className="whitespace-nowrap"><Lock className="mr-1 h-3 w-3" aria-hidden="true" />Admin (locked)</Badge>
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>Fixed in the server settings, so it cannot be changed here.</TooltipContent>
                      </Tooltip>
                    ) : (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm">{ROLE_LABELS[u.role]}</span>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button size="icon" variant="ghost" className="h-8 w-8 shrink-0 text-muted-foreground" aria-label={`Actions for ${u.email}`} disabled={busy === u.email}>
                              {busy === u.email ? <Loader2 className="animate-spin" /> : <MoreHorizontal />}
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuLabel>Change role</DropdownMenuLabel>
                            {ROLES.filter((r) => r !== u.role).map((r) => (
                              <DropdownMenuItem key={r} onSelect={() => setChanging({ email: u.email, role: r })}>Make {ROLE_LABELS[r]}</DropdownMenuItem>
                            ))}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={() => setRemoving(u.email)}>Remove user</DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent>
          <form onSubmit={add} aria-label="Add user">
            <DialogHeader>
              <DialogTitle>Add user</DialogTitle>
              <DialogDescription>They can sign in with this Google account.</DialogDescription>
            </DialogHeader>
            <div className="my-4 grid gap-3">
              <div>
                <Label htmlFor="u-email">Email</Label>
                <Input id="u-email" type="email" required placeholder="name@company.com" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} />
              </div>
              <div>
                <Label htmlFor="u-role">Role</Label>
                <Select value={newRole} onValueChange={(v) => setNewRole(v as Role)}>
                  <SelectTrigger id="u-role" aria-label="Role"><SelectValue /></SelectTrigger>
                  <SelectContent>{ROLES.map((r) => <SelectItem key={r} value={r}>{ROLE_LABELS[r]}</SelectItem>)}</SelectContent>
                </Select>
              </div>
            </div>
            <DialogFooter className="gap-2 sm:gap-0">
              <Button type="button" variant="outline" onClick={() => setAddOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={busy !== null}>{adding ? <Loader2 className="animate-spin" /> : <UserPlus />} Add user</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <ConfirmDialog open={changing !== null} onOpenChange={(o) => { if (!o) setChanging(null); }} title="Change role?" confirmLabel="Change role"
        description={changing ? `${changing.email} will become ${ROLE_LABELS[changing.role]}. What they can see and do changes right away.` : ""} onConfirm={() => { if (changing) void save(changing.email, changing.role); }} />
      <ConfirmDialog open={removing !== null} onOpenChange={(o) => { if (!o) setRemoving(null); }} destructive title="Remove user?" confirmLabel="Remove"
        description={`${removing ?? ""} can't sign in to Sales OS until you add them back.`} onConfirm={() => { if (removing) void remove(removing); }} />
    </section>
  );
}

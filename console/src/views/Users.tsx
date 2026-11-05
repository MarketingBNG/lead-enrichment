import { useState } from "react";
import { api } from "../api";
import type { Role } from "../types";
import { Empty, ErrorBox, fmtDate, Loading, useAsync } from "../ui";

const ROLE_LABELS: Record<Role, string> = { salesperson: "Salesperson", manager: "Manager", ops_admin: "Admin" };
const ROLES = Object.keys(ROLE_LABELS) as Role[];

/** Ops-admin page: everyone who has signed in (plus pre-assigned emails) with an editable role. */
export function UsersPage() {
  const users = useAsync(() => api.adminUsers(), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>();
  const [msg, setMsg] = useState<string>();
  const [newEmail, setNewEmail] = useState("");
  const [newRole, setNewRole] = useState<Role>("salesperson");

  const save = async (email: string, role: Role) => {
    setBusy(email); setErr(undefined); setMsg(undefined);
    try { await api.setUserRole(email, role); setMsg(`${email} is now ${ROLE_LABELS[role]}.`); users.reload(); return true; }
    catch (e) { setErr(e); return false; }
    finally { setBusy(null); }
  };

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const email = newEmail.trim().toLowerCase();
    if (email && (await save(email, newRole))) setNewEmail("");
  };

  return (
    <section aria-labelledby="users-h">
      <div className="page-head">
        <h1 id="users-h">Users</h1>
        <button className="btn btn-sm" onClick={() => users.reload()}>Refresh</button>
      </div>
      <p className="muted small">Anyone with an allowed Google account can sign in as a salesperson. Set other roles here. Admins listed in OPS_ADMIN_EMAILS are locked.</p>
      <ErrorBox error={users.error ?? err} />
      {msg && <p role="status">{msg}</p>}
      <form className="row" onSubmit={add} aria-label="Add user">
        <label className="sr-only" htmlFor="u-email">Email</label>
        <input id="u-email" type="email" required placeholder="name@company.com" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} />
        <label className="sr-only" htmlFor="u-role">Role</label>
        <select id="u-role" value={newRole} onChange={(e) => setNewRole(e.target.value as Role)}>
          {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
        </select>
        <button className="btn btn-sm" type="submit" disabled={busy !== null}>Add user</button>
      </form>
      {users.loading && !users.data ? <Loading label="Loading users" /> : !users.data?.length ? <Empty>No users yet.</Empty> : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">Email</th><th scope="col">Name</th><th scope="col">Last seen</th><th scope="col">Role</th></tr></thead>
            <tbody>
              {users.data.map((u) => (
                <tr key={u.email}>
                  <td>{u.email}</td>
                  <td>{u.name ?? <span className="muted">Not signed in yet</span>}</td>
                  <td>{u.lastSeenAt ? fmtDate(u.lastSeenAt) : "—"}</td>
                  <td>
                    {u.locked ? <span title="Set by OPS_ADMIN_EMAILS">Admin (locked)</span> : (
                      <select aria-label={`Role for ${u.email}`} value={u.role} disabled={busy === u.email}
                        onChange={(e) => void save(u.email, e.target.value as Role)}>
                        {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
                      </select>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

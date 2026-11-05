"use client";
import { useEffect, useState } from "react";
import { signIn } from "next-auth/react";
import { api } from "../api";
import { ErrorBox } from "../ui";

const DEV_USERS = [
  { id: "rep_1", label: "Salesperson (rep_1)" },
  { id: "mgr_1", label: "Manager (mgr_1)" },
  { id: "ops_1", label: "Ops admin (ops_1)" },
];

const IS_DEV = process.env.NODE_ENV !== "production";

const AUTH_ERRORS: Record<string, string> = {
  AccessDenied: "Your Google account's domain isn't allowed.",
  Configuration: "Google sign-in is not configured on the server.",
};

export function LoginPage({ error, callbackUrl = "/" }: { error?: string; callbackUrl?: string }) {
  const [userId, setUserId] = useState(DEV_USERS[0]!.id);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>();
  // Shown only when the service itself reports dev-login enabled (ENABLE_DEV_LOGIN=true, non-production).
  const [devEnabled, setDevEnabled] = useState(false);
  useEffect(() => {
    if (!IS_DEV) return;
    let live = true;
    api.authConfig().then((c) => { if (live) setDevEnabled(c.devLogin === true); }).catch(() => { if (live) setDevEnabled(false); });
    return () => { live = false; };
  }, []);

  const devLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(undefined);
    try { await api.devLogin(userId.trim()); window.location.assign(callbackUrl); }
    catch (x) { setErr(x); }
    finally { setBusy(false); }
  };

  const authError = error ? new Error(AUTH_ERRORS[error] ?? "Sign-in failed. Please try again.") : undefined;

  return (
    <main className="login-wrap" id="main">
      <div className="card login-card">
        <h1>Sales OS</h1>
        <p className="muted">Review drafts, confirm stage moves and work your next actions. Zoho CRM is read-only here: Sales OS never changes it.</p>
        <ErrorBox error={authError} />
        <button className="btn btn-primary btn-block" type="button" onClick={() => void signIn("google", { callbackUrl })}>
          Sign in with Google
        </button>

        {IS_DEV && devEnabled && (
          <form className="dev-login" onSubmit={devLogin}>
            <h2 className="h-sm">Development sign-in</h2>
            <p className="muted small">Enabled on the service with ENABLE_DEV_LOGIN=true; never available in production.</p>
            <label htmlFor="dev-user">User ID</label>
            <input id="dev-user" list="dev-users" value={userId} onChange={(e) => setUserId(e.target.value)} required />
            <datalist id="dev-users">
              {DEV_USERS.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}
            </datalist>
            <ErrorBox error={err} />
            <button className="btn btn-block" type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in as this user"}</button>
          </form>
        )}
      </div>
    </main>
  );
}

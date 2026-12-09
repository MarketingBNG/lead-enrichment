"use client";
import { useEffect, useState } from "react";
import { signIn } from "next-auth/react";
import { Loader2 } from "lucide-react";
import { api } from "../api";
import { ErrorBox, toastError } from "../ui";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";

const DEV_USERS = [
  { id: "rep_1", label: "Salesperson (rep_1)" },
  { id: "mgr_1", label: "Manager (mgr_1)" },
  { id: "ops_1", label: "Ops admin (ops_1)" },
];

const IS_DEV = process.env.NODE_ENV !== "production";

const AUTH_ERRORS: Record<string, string> = {
  AccessDenied: "This Google account is not allowed. Sign in with your company account, or ask an admin to add you.",
  Configuration: "Google sign-in is not set up yet. Ask an admin to fix it.",
};

function GoogleIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="h-4 w-4">
      <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" />
      <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23z" />
      <path fill="#FBBC05" d="M5.84 14.1A6.6 6.6 0 0 1 5.5 12c0-.73.13-1.44.34-2.1V7.06H2.18A11 11 0 0 0 1 12c0 1.77.43 3.45 1.18 4.94l3.66-2.84z" />
      <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z" />
    </svg>
  );
}

export function LoginPage({ error, callbackUrl = "/" }: { error?: string; callbackUrl?: string }) {
  const [userId, setUserId] = useState(DEV_USERS[0]!.id);
  const [busy, setBusy] = useState(false);
  const [googleBusy, setGoogleBusy] = useState(false);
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
    catch (x) { setErr(x); toastError(x, "Sign-in failed"); }
    finally { setBusy(false); }
  };

  const google = async () => {
    setGoogleBusy(true);
    try { await signIn("google", { callbackUrl }); }
    catch (x) { toastError(x, "Google sign-in failed"); setGoogleBusy(false); }
  };

  const authError = error ? new Error(AUTH_ERRORS[error] ?? "Sign-in failed. Please try again.") : undefined;

  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-4" id="main">
      <Card className="w-full max-w-md">
        <CardHeader>
          <h1 className="text-2xl font-bold tracking-tight">Sales OS</h1>
          <CardDescription>
            Review drafts, confirm stage moves and work your next actions. Zoho CRM is read-only here: Sales OS never changes it.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <ErrorBox error={authError} />
          <Button className="w-full" type="button" onClick={() => void google()} disabled={googleBusy}>
            {googleBusy ? <Loader2 className="animate-spin" /> : <span className="flex h-5 w-5 items-center justify-center rounded-full bg-white"><GoogleIcon /></span>}
            Sign in with Google
          </Button>

          {IS_DEV && devEnabled && (
            <form className="space-y-3" onSubmit={devLogin}>
              <Separator />
              <div>
                <h2 className="text-sm font-semibold">Development sign-in</h2>
                <p className="text-xs text-muted-foreground">Enabled on the service with ENABLE_DEV_LOGIN=true; never available in production.</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="dev-user">User ID</Label>
                <Input id="dev-user" list="dev-users" value={userId} onChange={(e) => setUserId(e.target.value)} required autoComplete="off" />
                <datalist id="dev-users">
                  {DEV_USERS.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}
                </datalist>
              </div>
              <ErrorBox error={err} />
              <Button variant="outline" className="w-full" type="submit" disabled={busy}>
                {busy && <Loader2 className="animate-spin" />}
                {busy ? "Signing in…" : "Sign in as this user"}
              </Button>
            </form>
          )}
        </CardContent>
      </Card>
    </main>
  );
}

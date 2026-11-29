/** NextAuth (Auth.js v5): Google sign-in limited to verified emails in ALLOWED_EMAIL_DOMAINS. */
import NextAuth from "next-auth";
import Google from "next-auth/providers/google";

/** Comma-separated list from env; no default (unset = nobody can sign in). */
export function allowedDomains(): string[] {
  return (process.env.ALLOWED_EMAIL_DOMAINS ?? "")
    .split(",").map((d) => d.trim().toLowerCase().replace(/^@/, "")).filter(Boolean);
}

export function isAllowedEmail(email: string | null | undefined, verified: unknown): boolean {
  if (!email || verified !== true) return false;
  const domain = email.trim().toLowerCase().split("@")[1];
  return !!domain && allowedDomains().includes(domain);
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  // Reads AUTH_GOOGLE_ID / AUTH_GOOGLE_SECRET; AUTH_SECRET signs the session JWT.
  // OAuth state + PKCE are both checked on the callback.
  // prompt=select_account: Google always shows the account picker, so after "Sign out" a person can pick a
  // different Google account instead of being signed straight back in as the same one.
  providers: [Google({ checks: ["pkce", "state"], authorization: { params: { prompt: "select_account" } } })],
  session: { strategy: "jwt" },
  trustHost: true,
  pages: { signIn: "/login", error: "/login" },
  callbacks: {
    signIn({ account, profile }) {
      if (account?.provider !== "google") return false;
      return isAllowedEmail(profile?.email, profile?.email_verified);
    },
  },
});

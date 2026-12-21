/** Protects every page except /login and /api/auth/*. The /sapi proxy answers 401 itself. */
import { NextResponse } from "next/server";
import { auth } from "@/auth";

const DEV_COOKIE = "sos_session";

/** The mailbox pages (and Google's OAuth callback) are never cached and never send a Referer anywhere. */
const MAILBOX = (p: string) => p === "/mailbox" || p.startsWith("/mailbox/");
function guard(pathname: string, res: NextResponse): NextResponse {
  if (MAILBOX(pathname)) { res.headers.set("Cache-Control", "no-store"); res.headers.set("Referrer-Policy", "no-referrer"); }
  return res;
}

export default auth((req) => {
  const { pathname, search } = req.nextUrl;
  const next = () => guard(pathname, NextResponse.next());
  if (pathname === "/login" || pathname.startsWith("/api/auth/") || pathname.startsWith("/sapi/")) return NextResponse.next();
  if (req.auth?.user?.email) return next();
  // Development only: AUTH_DISABLED=true skips sign-in entirely (the /sapi proxy acts as AUTH_DISABLED_EMAIL).
  if (process.env.NODE_ENV !== "production" && process.env.AUTH_DISABLED === "true") return next();
  // Development only: a service dev-login cookie stands in for a Google session.
  if (process.env.NODE_ENV !== "production" && req.cookies.get(DEV_COOKIE)) return next();
  const url = new URL("/login", req.nextUrl.origin);
  // Never carry Google's code / state into the login address: a signed-out callback just starts over at /mailbox.
  if (pathname === "/mailbox/callback") url.searchParams.set("callbackUrl", "/mailbox");
  else if (pathname !== "/") url.searchParams.set("callbackUrl", `${pathname}${search}`);
  return guard(pathname, NextResponse.redirect(url));
});

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};

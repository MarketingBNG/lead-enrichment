/** Protects every page except /login and /api/auth/*. The /sapi proxy answers 401 itself. */
import { NextResponse } from "next/server";
import { auth } from "@/auth";

const DEV_COOKIE = "sos_session";

export default auth((req) => {
  const { pathname, search } = req.nextUrl;
  if (pathname === "/login" || pathname.startsWith("/api/auth/") || pathname.startsWith("/sapi/")) return NextResponse.next();
  if (req.auth?.user?.email) return NextResponse.next();
  // Development only: AUTH_DISABLED=true skips sign-in entirely (the /sapi proxy acts as AUTH_DISABLED_EMAIL).
  if (process.env.NODE_ENV !== "production" && process.env.AUTH_DISABLED === "true") return NextResponse.next();
  // Development only: a service dev-login cookie stands in for a Google session.
  if (process.env.NODE_ENV !== "production" && req.cookies.get(DEV_COOKIE)) return NextResponse.next();
  const url = new URL("/login", req.nextUrl.origin);
  if (pathname !== "/") url.searchParams.set("callbackUrl", `${pathname}${search}`);
  return NextResponse.redirect(url);
});

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};

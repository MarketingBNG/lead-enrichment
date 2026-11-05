"use client";
import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { LoginPage } from "../../views/Login";

function Login() {
  const q = useSearchParams();
  const cb = q?.get("callbackUrl");
  // Only same-origin relative paths.
  const callbackUrl = cb && cb.startsWith("/") && !cb.startsWith("//") ? cb : "/";
  return <LoginPage error={q?.get("error") ?? undefined} callbackUrl={callbackUrl} />;
}

export default function LoginRoute() {
  return <Suspense fallback={null}><Login /></Suspense>;
}

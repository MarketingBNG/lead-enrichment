"use client";
import dynamic from "next/dynamic";
import { Suspense } from "react";

// The console shell reads localStorage and the session on mount, so it renders client-side only.
const App = dynamic(() => import("../../App").then((m) => m.App), { ssr: false });

export default function ConsolePage() {
  return (
    <Suspense fallback={null}>
      <App />
    </Suspense>
  );
}

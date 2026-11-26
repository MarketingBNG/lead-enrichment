"use client";
import dynamic from "next/dynamic";
import { Suspense } from "react";
import { ShellSkeleton } from "../../ui";

// The console shell reads localStorage and the session on mount, so it renders client-side only.
const App = dynamic(() => import("../../App").then((m) => m.App), { ssr: false, loading: () => <ShellSkeleton label="Loading" /> });

export default function ConsolePage() {
  return (
    <Suspense fallback={<ShellSkeleton label="Loading" />}>
      <App />
    </Suspense>
  );
}

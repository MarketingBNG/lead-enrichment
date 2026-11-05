"use client";
/** Path router on top of Next.js App Router: /path/segments?query */
import { usePathname, useRouter, useSearchParams } from "next/navigation";

export interface Route { path: string[]; query: URLSearchParams }

let push: ((url: string) => void) | undefined;

export function useRoute(): Route {
  const router = useRouter();
  push = (url) => router.push(url);
  const pathname = usePathname() ?? "/";
  const search = useSearchParams();
  return {
    path: pathname.split("/").filter(Boolean).map(decodeURIComponent),
    query: new URLSearchParams(search?.toString() ?? ""),
  };
}

export function href(path: string, query?: Record<string, string | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) q.set(k, v);
  const s = q.toString();
  return `${path}${s ? `?${s}` : ""}`;
}

export function navigate(path: string, query?: Record<string, string | undefined>) {
  const url = href(path, query);
  if (push) push(url);
  else window.location.assign(url);
}

"use client";
/** The notification bell in the header: unread count (checked every minute while the tab is open), the latest 30 on click. */
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Bell, Loader2 } from "lucide-react";
import { api } from "./api";
import type { NotificationList } from "./types";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

const POLL_MS = 60_000;

/**
 * A link to a page of Sales OS becomes an in-app path ("/today"). Old-style links ".../#/reviews/<id>", ".../#/brief/...",
 * ".../#/ops" are Sales OS pages whatever host they name (some senders build them from the service's address). Another
 * site's link stays as it is (null).
 */
export function inAppPath(link: string, origin: string): string | null {
  try {
    const u = new URL(link, origin);
    if (u.pathname === "/" && u.hash.startsWith("#/")) return u.hash.slice(1);
    if (u.origin !== origin) return null;
    return `${u.pathname}${u.search}${u.hash}`;
  } catch { return null; }
}

/** "just now", "5 min ago", "3 h ago", "yesterday", else the date. */
export function ago(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const min = Math.floor((now - t) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  if (h < 48) return "yesterday";
  return new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export function NotificationBell() {
  const [unread, setUnread] = useState(0);
  const [list, setList] = useState<NotificationList>();
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  const live = useRef(true);

  useEffect(() => {
    live.current = true;
    const load = () => {
      if (document.visibilityState !== "visible") return;
      api.notifications.unread().then((r) => { if (live.current) setUnread(r.unread); }, () => undefined);
    };
    load();
    const t = window.setInterval(load, POLL_MS);
    document.addEventListener("visibilitychange", load);
    return () => { live.current = false; window.clearInterval(t); document.removeEventListener("visibilitychange", load); };
  }, []);

  const open = () => {
    setState("loading");
    api.notifications.list(30).then((l) => {
      if (!live.current) return;
      setList(l); setState("idle"); setUnread(0);
      // Opening the bell marks everything read (the dots stay on this list until it is opened again).
      // Read up to the newest one shown: one that arrives meanwhile stays unread.
      if (l.unread > 0 && l.items[0]) api.notifications.seen(l.items[0].at).catch(() => undefined);
    }, () => { if (live.current) setState("failed"); });
  };

  const now = Date.now();
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const label = unread > 0 ? `Notifications, ${unread} unread` : "Notifications";
  return (
    <DropdownMenu onOpenChange={(o) => { if (o) open(); }}>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="relative shrink-0 rounded-full" aria-label={label} title={label}>
          <Bell className="h-5 w-5" aria-hidden="true" />
          {unread > 0 && (
            <span aria-hidden="true" className="absolute -right-0.5 -top-0.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-destructive px-1 text-[11px] font-semibold leading-none text-destructive-foreground">
              {unread > 99 ? "99+" : unread}
            </span>
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" collisionPadding={8} className="w-[22rem] max-w-[calc(100vw-1rem)] p-0">
        <DropdownMenuLabel className="px-3 py-2.5 text-sm font-semibold">Notifications</DropdownMenuLabel>
        <DropdownMenuSeparator className="my-0" />
        <div className="max-h-[min(28rem,70vh)] overflow-y-auto p-1">
          {state === "loading" && !list && (
            <div className="flex items-center gap-2 px-3 py-6 text-sm text-muted-foreground" role="status"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading…</div>
          )}
          {state === "failed" && (
            <div className="px-3 py-6 text-sm text-muted-foreground" role="alert">
              Could not load notifications. <button type="button" className="font-medium text-foreground underline underline-offset-2" onClick={open}>Try again</button>
            </div>
          )}
          {list && state !== "failed" && list.items.length === 0 && (
            <div className="px-3 py-6 text-sm text-muted-foreground">No notifications yet. Follow-ups due, leads given to you, reviews and alerts show here.</div>
          )}
          {list && state !== "failed" && list.items.map((n) => {
            const path = n.link ? inAppPath(n.link, origin) : null;
            const body = (
              <span className="flex w-full min-w-0 items-start gap-2.5">
                <span aria-hidden="true" className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", n.unread ? "bg-primary" : "bg-transparent")} />
                <span className="min-w-0 flex-1">
                  <span className={cn("block whitespace-normal break-words text-sm leading-snug", n.unread && "font-medium")}>{n.message}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">{ago(n.at, now)}{n.unread && <span className="sr-only"> (new)</span>}</span>
                </span>
              </span>
            );
            if (path) return <DropdownMenuItem key={n.id} asChild className="cursor-pointer px-2 py-2"><Link href={path}>{body}</Link></DropdownMenuItem>;
            if (n.link) return <DropdownMenuItem key={n.id} asChild className="cursor-pointer px-2 py-2"><a href={n.link} target="_blank" rel="noopener noreferrer">{body}</a></DropdownMenuItem>;
            return <DropdownMenuItem key={n.id} className="px-2 py-2">{body}</DropdownMenuItem>;
          })}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

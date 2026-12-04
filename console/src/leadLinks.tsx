"use client";
/** Links from numbers (Manager tiles, owner workload) to the Leads page with matching filters in the URL. */
import type React from "react";
import { href, navigate } from "./router";

/** Zoho statuses the Leads page can filter on from a link. */
export const LINK_STATUS = { untouched: "Untouched Lead", followup: "Follow-up" } as const;

const istDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

export interface LeadsLink {
  /** Zoho user id of the owner. Leave out for every owner. */
  owner?: string;
  status?: keyof typeof LINK_STATUS;
  /** Added to Zoho more than 7 days ago. */
  olderThan7d?: boolean;
  /** Only follow-ups that are due (same rule as the "Follow-ups due" counts). */
  followupDue?: boolean;
  /** Only leads still Untouched in Zoho although they were called. */
  called?: boolean;
}

/** Open leads (not converted, not Dead / Lost / Junk), every date, all tabs. */
export function leadsHref(l: LeadsLink = {}): string {
  const to = l.olderThan7d ? istDay(new Date(Date.now() - 7 * 86_400_000)) : undefined;
  return href("/leads", {
    // Called-still-Untouched leads are in Needs action (what the count is about); everything else: all leads.
    gate: l.called ? "action" : "all", open: "1",
    ...(to ? { to } : { range: "all" }),
    ...(l.owner ? { owner: l.owner } : {}),
    ...(l.status ? { status: LINK_STATUS[l.status] } : {}),
    ...(l.followupDue ? { followup: "due" } : {}),
    ...(l.called ? { called: "1" } : {}),
  });
}

/** A link that moves inside the app without a page reload (new tab / copy link still work). */
export function InternalLink({ to, className, title, children, ...rest }: { to: string; className?: string; title?: string; children: React.ReactNode } & Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, "href">) {
  return (
    <a {...rest} href={to} className={className} title={title} onClick={(e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      const u = new URL(to, "http://x");
      navigate(u.pathname, Object.fromEntries(u.searchParams));
    }}>{children}</a>
  );
}

/**
 * "Seen before" banner: this person or company is already in the lead list (a past client, a lead in a deal, another open lead,
 * or one that was closed). Shown above the call details so a returning client is never treated as a cold lead.
 * Covers people who came in as leads; clients created directly as contacts in the CRM are not included.
 */
import { useState } from "react";
import { History } from "lucide-react";
import { href } from "../router";
import { InternalLink } from "../leadLinks";
import type { RelatedLead } from "../types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

/** The heading says whether it is this person or someone else at the company: "Returning client" only for the same person. */
const HEADING: Record<RelatedLead["kind"], (r: RelatedLead) => string> = {
  client: (r) => (r.by === "company" ? "This company is a client" : "Returning client"),
  // A converted lead whose deal is not in the copy: it became a deal, but whether it is still open is not known.
  deal: (r) => (r.deal ? (r.by === "company" ? "Someone at this company is in a deal" : "Already in a deal")
    : r.by === "company" ? "Someone at this company became a deal before" : "Became a deal before"),
  lost_deal: (r) => (r.by === "company" ? "Someone at this company had a deal that was lost" : "Came before: the deal was lost"),
  open: (r) => (r.by === "company" ? "Someone else at this company is already a lead" : "This person is already in the list as another lead"),
  closed: () => "Came in before",
};
const VARIANT: Record<RelatedLead["kind"], "success" | "info" | "warning" | "default"> = { client: "success", deal: "info", open: "warning", lost_deal: "default", closed: "default" };
const variantOf = (r: RelatedLead) => (r.by === "company" && r.kind === "client" ? "info" : VARIANT[r.kind]);
const MATCH: Record<RelatedLead["by"], string> = { email: "same email", phone: "same phone number", company: "same company" };

const day = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { dateStyle: "medium" });
};

function stateText(r: RelatedLead): string {
  const d = r.deal;
  if (r.kind === "client") return `Deal won${d?.name ? `: ${d.name}` : ""}${d?.stage ? ` (${d.stage})` : ""}`;
  if (r.kind === "deal") return d && (d.name || d.stage) ? `In a deal${d.name ? `: ${d.name}` : ""}${d.stage ? ` (${d.stage})` : ""}` : "Converted to a deal";
  if (r.kind === "lost_deal") return `Deal lost${d?.lossReason ? `: ${d.lossReason}` : ""}`;
  return `${r.kind === "open" ? "Open lead" : "Closed"}${r.status ? `: ${r.status}` : ""}`;
}

/** `canOpen`: link to the other lead. The service marks a lead the viewer may not open as restricted (no name, no link). */
export function SeenBefore({ related, canOpen, className }: { related?: RelatedLead[] | null; canOpen: boolean; className?: string }) {
  const [all, setAll] = useState(false);
  if (!related?.length) return null;
  const top = related[0]!;
  const shown = all ? related : related.slice(0, 2);
  return (
    <Alert variant={variantOf(top)} role="status" className={className}>
      <History className="h-4 w-4" aria-hidden="true" />
      <AlertTitle className="leading-snug">{HEADING[top.kind](top)}</AlertTitle>
      <AlertDescription className="text-foreground">
        <ul className="space-y-1">
          {shown.map((r) => {
            const when = r.convertedAt ? `converted ${day(r.convertedAt)}` : r.createdAt ? `added ${day(r.createdAt)}` : "";
            const label = r.restricted || !r.name ? "Another lead (not yours)" : `${r.name}${r.company ? ` · ${r.company}` : ""}`;
            return (
              <li key={r.leadId} className="[overflow-wrap:anywhere]">
                {canOpen && !r.restricted
                  ? <InternalLink to={href(`/leads/${encodeURIComponent(r.leadId)}`)} className="rounded-sm font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{label}</InternalLink>
                  : <span className="font-medium">{label}</span>}
                <span className="text-muted-foreground"> ({MATCH[r.by]})</span>
                {": "}{stateText(r)}
                {r.ownerName ? ` · handled by ${r.ownerName}` : ""}{when ? ` · ${when}` : ""}
              </li>
            );
          })}
        </ul>
        {related.length > 2 && (
          <button type="button" className="mt-1 min-h-11 text-sm font-medium underline underline-offset-2 sm:min-h-0" onClick={() => setAll((v) => !v)}>
            {all ? "Show fewer" : `Show ${related.length - 2} more`}
          </button>
        )}
      </AlertDescription>
    </Alert>
  );
}

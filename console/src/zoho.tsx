import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";

let crmBase: string | null = null;
/** Set once from /sapi/me (the service derives it from its Zoho region). */
export function setZohoCrmBase(b?: string | null) { crmBase = b && /^https:\/\/crm\.zoho\.[a-z.]+$/.test(b) ? b : null; }

/** Link to the lead in Zoho CRM, or null (no region known, or a Sales OS-only lead with a local_ id). */
export function zohoLeadUrl(id?: string | null): string | null {
  if (!crmBase || !id || id.startsWith("local_") || !/^[A-Za-z0-9_-]+$/.test(id)) return null;
  return `${crmBase}/crm/tab/Leads/${id}`;
}

/** "Open in Zoho": new tab, nothing is changed in Zoho from here. */
export function OpenInZoho({ id, className }: { id?: string | null; className?: string }) {
  const href = zohoLeadUrl(id);
  if (!href) return null;
  return (
    <Button size="sm" variant="outline" className={className ?? "h-11 sm:h-8"} asChild>
      <a href={href} target="_blank" rel="noopener noreferrer"><ExternalLink />Open in Zoho<span className="sr-only"> (new tab)</span></a>
    </Button>
  );
}

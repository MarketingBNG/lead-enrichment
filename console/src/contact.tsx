import { Copy, ExternalLink, Mail, MessageCircle, Phone } from "lucide-react";
import { toastError, toastOk } from "./ui";
import { zohoLeadUrl } from "./zoho";
import { Button } from "@/components/ui/button";

type Enriched = Record<string, { value: unknown } | undefined> | undefined;
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** Best phone and email to use: the lead's own first, else what enrichment found. */
export function bestContact(lead: { phone?: string; email?: string }, fields?: Enriched): { phone?: string; email?: string } {
  return {
    phone: str(lead.phone) ?? str(fields?.phone?.value),
    email: str(fields?.personalEmail?.value) ?? str(lead.email) ?? str(fields?.email?.value),
  };
}

/** The first number in a field: cuts at "/", ",", ";", " or " and at an extension. */
function firstNumber(raw: string): string {
  return (raw.split(/[\/;,]|\s+or\s+|\s*(?:ext\.?|extn\.?|x)\s*\d/i)[0] ?? "").replace(/\(\s*0\s*\)/g, "").trim();
}

/** Digits of the first number, and whether it carries a country code (+ or 00). Null if it is not a real number. */
function parsePhone(raw: string): { digits: string; intl: boolean } | null {
  const first = firstNumber(raw);
  let digits = first.replace(/\D/g, "");
  let intl = /^\W*\+/.test(first) || digits.startsWith("00");
  if (digits.startsWith("00")) digits = digits.slice(2);
  // Country code typed without "+": 91 + a 10-digit Indian mobile, or 1 + a 10-digit US number.
  if (!intl && ((digits.length === 12 && /^91[6-9]/.test(digits)) || (digits.length === 11 && /^1[2-9]/.test(digits)))) intl = true;
  if (intl && digits.startsWith("910")) digits = `91${digits.slice(3)}`;
  return digits.length >= 7 && digits.length <= 15 ? { digits, intl } : null;
}

/** Dialable form: digits with one leading + kept. Empty if the value is not a number. */
export function telNumber(raw: string): string {
  const p = parsePhone(raw);
  return p ? (p.intl ? `+${p.digits}` : p.digits) : "";
}

/** wa.me wants digits only, with the country code. A bare Indian number gets 91. Empty if not a number. */
export function whatsappNumber(raw: string): string {
  const p = parsePhone(raw);
  if (!p) return "";
  let d = p.digits;
  if (!p.intl) {
    if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
    if (d.length === 10 && /^[6-9]/.test(d)) d = `91${d}`;
  }
  return d;
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toastOk("Number copied");
  } catch {
    try {
      const t = document.createElement("textarea");
      t.value = text; t.style.position = "fixed"; t.style.opacity = "0";
      document.body.appendChild(t); t.select(); document.execCommand("copy"); t.remove();
      toastOk("Number copied");
    } catch (e) { toastError(e, "Could not copy"); }
  }
}

/**
 * Phone-only bottom bar: Call / WhatsApp / Email / Zoho, always in thumb reach.
 * "fixed" sticks to the screen (lead page); "sticky" sticks to the bottom of the scrolling popup.
 */
export function MobileContactBar({ phone, email, zohoId, mode = "fixed" }: { phone?: string; email?: string; zohoId?: string | null; mode?: "fixed" | "sticky" }) {
  const tel = telNumber(phone ?? "");
  const mail = email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : "";
  const zoho = zohoLeadUrl(zohoId);
  const cls = "flex h-12 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-md text-xs font-medium [&>svg]:h-5 [&>svg]:w-5";
  const on = `${cls} text-foreground hover:bg-accent`;
  const off = `${cls} pointer-events-none text-muted-foreground/50`;
  const pos = mode === "fixed" ? "fixed inset-x-0 bottom-0 z-40" : "sticky bottom-0 z-10";
  return (
    <nav aria-label="Contact this lead" className={`${pos} border-t bg-card px-2 pt-1.5 shadow-[0_-2px_8px_rgba(0,0,0,0.08)] pb-[max(0.375rem,env(safe-area-inset-bottom))] md:hidden`}>
      <div className="flex items-stretch gap-1">
        {tel ? <a className={`${cls} bg-primary text-primary-foreground hover:bg-primary/90`} href={`tel:${tel}`}><Phone />Call</a> : <span className={off} aria-disabled="true"><Phone />Call</span>}
        {tel ? <a className={on} href={`https://wa.me/${whatsappNumber(phone ?? "")}`} target="_blank" rel="noopener noreferrer"><MessageCircle />WhatsApp</a> : <span className={off} aria-disabled="true"><MessageCircle />WhatsApp</span>}
        {mail ? <a className={on} href={`mailto:${encodeURIComponent(mail).replace(/%40/g, "@")}`}><Mail />Email</a> : <span className={off} aria-disabled="true"><Mail />Email</span>}
        {zoho && <a className={on} href={zoho} target="_blank" rel="noopener noreferrer"><ExternalLink />Zoho<span className="sr-only"> (open in Zoho, new tab)</span></a>}
      </div>
    </nav>
  );
}

/** Call, WhatsApp, Email and Copy buttons. Big tap targets on phones. */
export function ContactActions({ phone, email }: { phone?: string; email?: string }) {
  if (!telNumber(phone ?? "")) phone = undefined;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) email = undefined;
  if (!phone && !email) return <p className="text-sm text-muted-foreground">No phone or email yet.</p>;
  const btn = "h-11 sm:h-8";
  return (
    <div className="flex flex-wrap items-center gap-2" aria-label="Contact">
      {phone && (
        <>
          <Button size="sm" variant="default" className={btn} asChild><a href={`tel:${telNumber(phone)}`}><Phone />Call</a></Button>
          <Button size="sm" variant="outline" className={btn} asChild><a href={`https://wa.me/${whatsappNumber(phone)}`} target="_blank" rel="noopener noreferrer"><MessageCircle />WhatsApp</a></Button>
        </>
      )}
      {email && <Button size="sm" variant="outline" className={btn} asChild><a href={`mailto:${encodeURIComponent(email).replace(/%40/g, "@")}`}><Mail />Email</a></Button>}
      {phone && <Button size="sm" variant="ghost" className={btn} onClick={() => copyText(phone)}><Copy />Copy number</Button>}
      {phone && <span className="text-sm text-muted-foreground">{phone}</span>}
    </div>
  );
}

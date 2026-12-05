import { useEffect, useState } from "react";
import { Clock, Copy, ExternalLink, Mail, MessageCircle, Phone } from "lucide-react";
import { Badge, toastError, toastOk } from "./ui";
import { parsePhone } from "./phone";
import { CALL_FROM_HOUR, CALL_UNTIL_HOUR, localTimeOf, zonesForPhone } from "./localTime";
import { zohoLeadUrl } from "./zoho";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

type Enriched = Record<string, { value: unknown } | undefined> | undefined;
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** Best phone and email to use: the lead's own first, else what enrichment found. */
export function bestContact(lead: { phone?: string; email?: string }, fields?: Enriched): { phone?: string; email?: string } {
  return {
    phone: str(lead.phone) ?? str(fields?.phone?.value),
    email: str(fields?.personalEmail?.value) ?? str(lead.email) ?? str(fields?.email?.value),
  };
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

/** The current time, refreshed every half minute (for clocks on screen). */
function useNow(everyMs = 30_000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const tick = () => setNow(new Date());
    const h = setInterval(tick, everyMs);
    // A background tab's timer is slowed or paused: show the right time as soon as the tab is back.
    const onShow = () => { if (document.visibilityState === "visible") tick(); };
    document.addEventListener("visibilitychange", onShow);
    return () => { clearInterval(h); document.removeEventListener("visibilitychange", onShow); };
  }, [everyMs]);
  return now;
}

const hourText = (h: number) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? "am" : "pm"}`;

/**
 * The lead's local time and an "OK to call now" hint, from the phone's country or area code (a bare number needs the lead's
 * country). Renders nothing when the place is not known. A hint only: the rep decides.
 */
export function LocalTimeChip({ phone, country, className }: { phone?: string | null; country?: string | null; className?: string }) {
  const now = useNow();
  const t = localTimeOf(zonesForPhone(phone, country), now);
  if (!t) return null;
  const tip = `Their local time, from the phone number's ${parsePhone(phone ?? "")?.intl ? "country or area code" : "area and the lead's country"}.`
    + `${t.spans ? " This area code covers more than one time zone." : ""} Calling hours: ${hourText(CALL_FROM_HOUR)} to ${hourText(CALL_UNTIL_HOUR)}, Monday to Friday, their time. A hint only.`;
  return (
    <span className={className} title={tip}>
      <Badge tone={t.ok ? "ok" : "warn"} className="h-auto gap-1 whitespace-normal text-left">
        <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>Their time: {t.text} · {t.ok ? "OK to call now" : t.why}</span>
      </Badge>
    </span>
  );
}

/** WhatsApp's logo (Simple Icons, CC0): an icon-only button needs a shape people know, and a plain chat bubble is not it. */
export function WhatsAppIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false" {...props}>
      <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 0 1-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 0 1-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 0 1 2.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0 0 12.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 0 0 5.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 0 0-3.48-8.413Z" />
    </svg>
  );
}

/** Icon-only control: the name shows on hover and is the accessible label. */
function Tip({ label, children }: { label: string; children: React.ReactElement }) {
  return <Tooltip><TooltipTrigger asChild>{children}</TooltipTrigger><TooltipContent>{label}</TooltipContent></Tooltip>;
}

/** Call, WhatsApp, Email and Copy number as icon buttons, with the number shown. Big tap targets on phones. */
export function ContactActions({ phone, email }: { phone?: string; email?: string }) {
  if (!telNumber(phone ?? "")) phone = undefined;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) email = undefined;
  if (!phone && !email) return <p className="text-sm text-muted-foreground">No phone or email yet.</p>;
  const btn = "h-11 w-11 p-0 sm:h-8 sm:w-8";
  return (
    <div className="flex flex-wrap items-center gap-2" aria-label="Contact">
      {phone && (
        <>
          <Tip label="Call"><Button size="sm" variant="default" className={btn} asChild><a href={`tel:${telNumber(phone)}`} aria-label="Call"><Phone /></a></Button></Tip>
          <Tip label="WhatsApp"><Button size="sm" variant="outline" className={btn} asChild><a href={`https://wa.me/${whatsappNumber(phone)}`} target="_blank" rel="noopener noreferrer" aria-label="WhatsApp (new tab)"><WhatsAppIcon /></a></Button></Tip>
        </>
      )}
      {email && <Tip label={`Email ${email}`}><Button size="sm" variant="outline" className={btn} asChild><a href={`mailto:${encodeURIComponent(email).replace(/%40/g, "@")}`} aria-label={`Email ${email}`}><Mail /></a></Button></Tip>}
      {phone && <span className="text-sm text-muted-foreground">{phone}</span>}
      {phone && <Tip label="Copy number"><Button size="sm" variant="ghost" className={btn} aria-label="Copy number" onClick={() => copyText(phone)}><Copy /></Button></Tip>}
    </div>
  );
}

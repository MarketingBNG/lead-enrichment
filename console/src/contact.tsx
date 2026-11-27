import { Copy, Mail, MessageCircle, Phone } from "lucide-react";
import { toastError, toastOk } from "./ui";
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
  const intl = /^\W*\+/.test(first) || digits.startsWith("00");
  if (digits.startsWith("00")) digits = digits.slice(2);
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

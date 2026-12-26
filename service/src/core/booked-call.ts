/**
 * Calls a rep booked in the CRM for later (Zoho: a call that is Scheduled, or Overdue once its time has passed with nobody marking it done).
 * A booked call is a plan, never a call made: it does not count as contact, and the lead is due when the plan is.
 */
export interface BookedCall {
  /** When the call is booked for. */
  at: string;
  /** When it was booked (null = not known). */
  madeAt: string | null;
}
/** later = booked for a coming day; due = today (India day), or its time came less than an hour ago; missed = its time passed and nobody called. */
export interface BookedState { at: string; state: "later" | "due" | "missed" }

/** A call this close before the booked time (and made after the booking) is that call, made a little early; and a booked call is "missed" only this long after its time. */
const NEAR_MS = 60 * 60_000;
/** Booked calls kept per lead: the coming ones (earliest first) and the newest one nobody made. */
const KEEP_COMING = 10;
const istDay = (t: number) => new Date(t + 330 * 60_000).toISOString().slice(0, 10);
const ms = (s: string | null | undefined): number => { const t = s ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : NaN; };

/** Made: a real call at or after the booked time, or up to an hour before it and nearer to it than to when it was booked
 * (the call that ended in "call me at 4", or a redial seconds after booking, is not the 4 o'clock call). */
function made(b: BookedCall, lastCallAt: number): boolean {
  if (!Number.isFinite(lastCallAt)) return false;
  const at = ms(b.at), bookedOn = ms(b.madeAt);
  return lastCallAt >= at || (lastCallAt >= at - NEAR_MS && !(lastCallAt <= (bookedOn + at) / 2));
}

const split = (list: readonly BookedCall[], lastCallAt: number, now: number) => {
  const open = list.filter((b) => Number.isFinite(ms(b.at)) && !made(b, lastCallAt)).sort((a, b) => ms(a.at) - ms(b.at));
  return { past: open.filter((b) => ms(b.at) + NEAR_MS <= now), coming: open.filter((b) => ms(b.at) + NEAR_MS > now) };
};

/** What is worth keeping of a lead's booked calls: every coming one (at most 10) and the newest one nobody made. */
export function keepBooked(list: readonly BookedCall[], lastCallAt: string | null, now: number): BookedCall[] {
  const { past, coming } = split(list, ms(lastCallAt), now);
  return [...past.slice(-1), ...coming.slice(0, KEEP_COMING)];
}

/** The booked call that decides what to do with the lead now; null = none open. `lastCallAt` = the last real call on the lead, from any source. */
export function bookedState(list: readonly BookedCall[] | null | undefined, lastCallAt: string | null | undefined, now: Date): BookedState | null {
  if (!list?.length) return null;
  const t = now.getTime();
  const { past, coming } = split(list, ms(lastCallAt), t);
  const missed = past[past.length - 1], next = coming[0];
  // Booked again after the missed one was booked: the newer plan stands.
  const again = !!missed && coming.some((b) => ms(b.madeAt) > (Number.isFinite(ms(missed.madeAt)) ? ms(missed.madeAt) : -Infinity));
  if (missed && !again) return { at: missed.at, state: "missed" };
  if (!next) return null;
  return { at: next.at, state: istDay(ms(next.at)) <= istDay(t) ? "due" : "later" };
}

/**
 * The calls Sales OS stored on an allocated lead that really are extra to the CRM's own call list. An entry copied from the CRM (source
 * "zoho") is left out once that list was read: it holds the same call, and an entry copied before 26 Dec 2026 may be a booked call nobody made.
 */
export function ownCalls<C extends { source: string }>(calls: readonly C[] | null | undefined, crmCallsKnown: boolean): C[] {
  return (calls ?? []).filter((c) => !(crmCallsKnown && c.source === "zoho"));
}

/**
 * Marked called only from the CRM's list, by an entry that is no call made (before 26 Dec 2026 a booked or cancelled call counted once its
 * time passed). The stored allocation is left as it is, so nobody's lead moves; whoever reports on it reads it as not called.
 * Needs the lead's call summary read under the current rules. Never said of a converted lead (the CRM moves its calls to the contact or deal).
 */
export function neverReallyCalled(a: { firstCallAt?: string; calls: readonly { source: string }[] }, crm: { zohoCalls?: { last: string | null }; converted?: boolean } | null | undefined): boolean {
  if (!a.firstCallAt || !a.calls.length || !crm?.zohoCalls || crm.converted || !a.calls.every((c) => c.source === "zoho")) return false;
  const last = crm.zohoCalls.last;
  return !last || Date.parse(last) < Date.parse(a.firstCallAt);
}

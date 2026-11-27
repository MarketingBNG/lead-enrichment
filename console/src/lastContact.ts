/** "Today" / "yesterday" / "3 days ago" / "2 months ago" for the last time anyone contacted a lead. Empty when unknown. */
export function agoText(iso?: string | null, now: number = Date.now()): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return "";
  if (t > now + 60_000) return ""; // scheduled / future time: not a past contact
  // Calendar days in India time (the team's day), not 24h blocks.
  const day = (ms: number) => Math.floor((ms + 19_800_000) / 86_400_000);
  const days = day(now) - day(t);
  if (days < 1) return "Today";
  if (days === 1) return "yesterday";
  if (days < 60) return `${days} days ago`;
  const months = Math.floor(days / 30);
  return months < 12 ? `${months} months ago` : "over a year ago";
}

/** "Last contact: 3 days ago", or "No contact recorded" when nothing is known (not proof nobody called: the list may not have read Zoho yet). */
export const lastContactLabel = (iso?: string | null): string => {
  const a = agoText(iso);
  return a ? `Last contact: ${a}` : "No contact recorded";
};

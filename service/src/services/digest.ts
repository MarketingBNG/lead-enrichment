/**
 * Manager digest (G23): a short daily text, with a weekly part on Mondays, posted to a manager-only chat channel (a Zoho Cliq
 * or Slack-style incoming webhook that takes {"text"}). Plain database reads only: no AI, no Zoho write, nothing customer-facing.
 * - Settings (kv `digest:settings`): the channel's webhook address (it carries the channel's key, so it is kept like a secret and
 *   only its host and last 4 characters are shown) and an on/off switch. Separate from ALERT_WEBHOOK_URL so digests never mix
 *   with rep alerts.
 * - The `managerDigest` job runs every 5 minutes and sends once a day from 9:00 India time. The day it was sent is stored, so a
 *   restart never posts it twice; a failed send is tried again on the next runs, at most 3 times a day.
 * - A line with nothing to say is left out.
 */
import type { Deps } from "../deps.js";
import { computeLeadSummary } from "../core/lead-summary.js";
import { tierOfPriority } from "../core/gate.js";
import { monthSpend } from "../research/spend-guard.js";
import { getResearchPause } from "../research/pause.js";
import { latestAudit } from "../research/audit.js";
import { mirrorReady } from "./lead-mirror.js";
import { SPEND_USED_KEY, spendKey } from "./ad-spend.js";
import { leadCountRows } from "../http/routes/manager.js";
import { dialerUrlProblem, fetchErrorText } from "./dialer-link.js";

export const DIGEST_SETTINGS_KEY = "digest:settings";
/** The scheduled 9:00 send (decides "done today"); a manual "Send now" is kept apart so it never changes that. */
export const DIGEST_LAST_KEY = "digest:last";
export const DIGEST_MANUAL_KEY = "digest:manual";
/** India Standard Time, UTC+5:30 (no daylight saving). */
const IST_MS = 330 * 60_000;
export const DIGEST_HOUR_IST = 9;
const MAX_TRIES_PER_DAY = 3;
const TIMEOUT_MS = 10_000;

export interface DigestSettings { url: string | null; enabled: boolean; updatedAt?: string; updatedBy?: string }
export interface DigestSend { day: string; at: string; ok: boolean; status: number; tries: number; manual?: boolean; error?: string; /** Written before the POST: a send that is under way. */ sending?: boolean }

export async function loadDigestSettings(deps: Pick<Deps, "stores">): Promise<DigestSettings> {
  const raw = await deps.stores.kv.get(DIGEST_SETTINGS_KEY);
  if (!raw) return { url: null, enabled: false };
  const v = JSON.parse(raw) as Partial<DigestSettings>;
  return { url: typeof v.url === "string" ? v.url : null, enabled: v.enabled === true, ...(v.updatedAt ? { updatedAt: v.updatedAt } : {}), ...(v.updatedBy ? { updatedBy: v.updatedBy } : {}) };
}
export async function saveDigestSettings(deps: Pick<Deps, "stores">, s: DigestSettings): Promise<void> {
  await deps.stores.kv.set(DIGEST_SETTINGS_KEY, JSON.stringify(s));
}
const readSend = async (deps: Pick<Deps, "stores">, key: string): Promise<DigestSend | null> => {
  const raw = await deps.stores.kv.get(key).catch(() => null);
  try { return raw ? JSON.parse(raw) as DigestSend : null; } catch { return null; }
};
/** The most recent send, scheduled or manual, for the settings screen. */
export async function lastDigestSend(deps: Pick<Deps, "stores">): Promise<DigestSend | null> {
  const [a, b] = await Promise.all([readSend(deps, DIGEST_LAST_KEY), readSend(deps, DIGEST_MANUAL_KEY)]);
  return !a ? b : !b ? a : a.at >= b.at ? a : b;
}

/** What the settings screen sees: never the full address (it holds the channel key), only its host and last 4 characters. */
export function digestView(s: DigestSettings, last: DigestSend | null) {
  let host: string | null = null;
  try { host = s.url ? new URL(s.url).host : null; } catch { host = null; }
  return { url: { set: !!s.url, host, hint: s.url ? s.url.slice(-4) : null }, enabled: s.enabled, hourIst: DIGEST_HOUR_IST,
    updatedAt: s.updatedAt ?? null, updatedBy: s.updatedBy ?? null, lastSend: last };
}

export const digestUrlProblem = dialerUrlProblem;

/** yyyy-MM-dd in India time. */
export const istDay = (d: Date): string => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
const istHour = (d: Date): number => new Date(d.getTime() + IST_MS).getUTCHours();
/** UTC instant when the India-time day `day` (yyyy-MM-dd) starts. */
const istDayStart = (day: string): Date => new Date(Date.parse(`${day}T00:00:00.000Z`) - IST_MS);
const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00.000Z`) + n * 86_400_000).toISOString().slice(0, 10);
const fmtDay = (day: string, withWeekday = true): string =>
  new Date(`${day}T12:00:00.000Z`).toLocaleDateString("en-GB", { ...(withWeekday ? { weekday: "short" } : {}), day: "numeric", month: "short", timeZone: "UTC" });
const money = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
const reasonWords = (r: string) => r.replace(/_/g, " ");

/** Research results for leads requested in [from, to): passed by tier and held with the top reasons. Null when there were none. */
async function researchLine(deps: Deps, from: Date, to: Date): Promise<string | null> {
  const o = await deps.stores.research.overview(from.toISOString(), to.toISOString(), 500);
  if (!o.passed && !o.held) return null;
  const tiers: Record<string, number> = {};
  for (const r of o.topPassed) { const t = tierOfPriority(r.gate?.priority); if (t) tiers[t] = (tiers[t] ?? 0) + 1; }
  const tierText = ["A", "B", "C"].filter((t) => tiers[t]).map((t) => `${t} ${tiers[t]}`).join(", ");
  const top = Object.entries(o.reasons).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([r, n]) => `${reasonWords(r)} ${n}`).join(", ");
  return `${o.passed} passed${tierText && o.topPassed.length === o.passed ? ` (Tier ${tierText})` : ""}, ${o.held} held${top ? ` (${top})` : ""}`;
}

/** Leads created in [from, to), counted page by page from the local copy of Zoho leads. */
async function newLeadCount(deps: Deps, from: Date, to: Date): Promise<number | null> {
  if (!deps.stores.leadMirror || !(await mirrorReady(deps).catch(() => false))) return null;
  let n = 0;
  let cursor: string | null = null;
  for (let page = 0; page < 100; page++) {
    const r: Awaited<ReturnType<NonNullable<Deps["stores"]["leadMirror"]>["query"]>> = await deps.stores.leadMirror.query({
      createdAfter: new Date(from.getTime() - 1).toISOString(), createdBefore: to.toISOString(), limit: 2000, cursor,
      omit: ["description", "servicesRequired", "clientCategory", "consent", "email", "phone", "title"] });
    n += r.items.length;
    cursor = r.nextCursor;
    if (cursor === null) break;
  }
  return n;
}

/** The digest text for the India-time day of `now`; Mondays add last week. Every line is optional: one with no data is left out. */
export async function buildDigest(deps: Deps, now = deps.clock.now()): Promise<{ text: string; day: string; weekly: boolean }> {
  const today = istDay(now);
  const yesterday = addDays(today, -1);
  const [yStart, tStart] = [istDayStart(yesterday), istDayStart(today)];
  const weekly = new Date(`${today}T12:00:00.000Z`).getUTCDay() === 1;
  const lines: string[] = [`*Sales OS daily digest: ${fmtDay(today)}*`];
  const safe = async <T>(what: string, f: () => Promise<T>): Promise<T | null> => {
    try { return await f(); } catch (err) { deps.log.warn({ event: "digest_line_failed", line: what, err: err instanceof Error ? err.message : String(err) }, "a digest line could not be read"); return null; }
  };

  const newLeads = await safe("new leads", () => newLeadCount(deps, yStart, tStart));
  if (newLeads) lines.push(`New leads yesterday: ${newLeads}`);
  const research = await safe("research", () => researchLine(deps, yStart, tStart));
  if (research) lines.push(`Researched yesterday: ${research}`);

  const summary = await safe("leads", async () => deps.stores.leadMirror && (await mirrorReady(deps))
    ? computeLeadSummary(await leadCountRows(deps), deps.config.enrichment.excludedStatuses) : null);
  if (summary && summary.open) {
    lines.push(`Open leads: ${summary.open}${summary.untouched ? `, ${summary.untouched} untouched` : ""}${summary.unassigned ? `, ${summary.unassigned} with no owner` : ""}`);
    const owners = summary.byOwner.filter((o) => o.ownerId && o.untouched > 0).sort((a, b) => b.untouched - a.untouched).slice(0, 5);
    if (owners.length) {
      const users = await deps.crm.listUsers().catch(() => []);
      const name = (id: string) => { const u = users.find((x) => x.id === id); return u?.name || u?.email || "Unknown owner"; };
      lines.push(`Untouched by owner: ${owners.map((o) => `${name(o.ownerId!)} ${o.untouched}`).join(", ")}`);
    }
  }

  if (deps.config.enrichment.research.enabled) {
    const spend = await safe("spend", () => monthSpend(deps));
    if (spend && (spend.aiUsd > 0 || spend.budgetUsd > 0)) {
      lines.push(`AI research spend this month: ${money(spend.aiUsd)}${spend.budgetUsd ? ` of ${money(spend.budgetUsd)} (${spend.pctBudget ?? 0}%)` : ""}${spend.projectedUsd !== null && spend.aiUsd > 0 ? `, heading for ${money(spend.projectedUsd)}` : ""}`);
    }
    const pause = await safe("pause", () => getResearchPause(deps, { fresh: true }));
    if (pause?.paused) lines.push(`Paid research is PAUSED${pause.byName || pause.by ? ` by ${pause.byName ?? pause.by}` : ""}${pause.reason ? `: ${pause.reason}` : ""}`);
  }

  // Ad spend (G27) is typed by hand and easy to forget: in the first days of a month, remind once spend has been used and last month has none.
  if (Number(today.slice(8, 10)) <= 5) {
    const prev = addDays(today.slice(0, 8) + "01", -1).slice(0, 7);
    const ask = await safe("ad spend", async () => (await deps.stores.kv.get(SPEND_USED_KEY)) && !(await deps.stores.kv.get(spendKey(prev))) ? prev : null);
    if (ask) lines.push(`Ad spend for ${new Date(`${ask}-15T12:00:00.000Z`).toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" })} is not entered yet: add it in Team report > Sales (the Campaigns, Lead sources or UTM tables).`);
  }

  if (weekly) {
    const wStart = istDayStart(addDays(today, -7));
    lines.push("", `*Last week (${fmtDay(addDays(today, -7), false)} to ${fmtDay(yesterday, false)})*`);
    const wNew = await safe("week new leads", () => newLeadCount(deps, wStart, tStart));
    if (wNew) lines.push(`New leads: ${wNew}`);
    const wResearch = await safe("week research", () => researchLine(deps, wStart, tStart));
    if (wResearch) lines.push(`Researched: ${wResearch}`);
    const audit = await safe("accuracy", () => latestAudit(deps));
    if (audit && audit.pct !== null) lines.push(`Research accuracy check: ${audit.pct}% of checked facts right (${audit.sampled} leads, ${fmtDay(istDay(new Date(audit.at)), false)})`);
    if (lines[lines.length - 1]!.startsWith("*Last week")) lines.push("No activity to report.");
  }
  if (lines.length === 1) lines.push("Nothing new to report.");
  return { text: lines.join("\n"), day: today, weekly };
}

/** One POST of {text}. Never throws; redirects are not followed (the address holds the channel key). */
export async function postDigest(url: string, text: string): Promise<{ ok: boolean; status: number; error?: string }> {
  try {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "user-agent": "sales-os" },
      body: JSON.stringify({ text }), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });
    if (res.status >= 300 && res.status < 400) return { ok: false, status: res.status, error: "The address redirects elsewhere; use the final address" };
    if (!res.ok) return { ok: false, status: res.status, error: (await res.text().catch(() => "")).slice(0, 300) || `HTTP ${res.status}` };
    return { ok: true, status: res.status };
  } catch (err) {
    return { ok: false, status: 0, error: fetchErrorText(err) };
  }
}

/** A send recorded as "under way" this long ago is taken to be another instance's; after that it counts as a failed try. */
const SENDING_GRACE_MS = 2 * 60_000;

/**
 * Builds and sends today's digest. The attempt is recorded before the POST (so a restart, or a second instance during a deploy,
 * does not post it again, and a failed write afterwards cannot make it repeat for ever); the result replaces it.
 * A manual send ("Send now") is kept under its own key: it never counts as, or replaces, the scheduled one.
 */
export async function sendDigest(deps: Deps, opts: { manual?: boolean } = {}): Promise<DigestSend & { text: string }> {
  const s = await loadDigestSettings(deps);
  const now = deps.clock.now();
  const { text, day } = await buildDigest(deps, now);
  const key = opts.manual ? DIGEST_MANUAL_KEY : DIGEST_LAST_KEY;
  const prev = opts.manual ? null : await readSend(deps, DIGEST_LAST_KEY);
  const tries = (prev?.day === day ? prev.tries : 0) + 1;
  const base = { day, at: now.toISOString(), tries, ...(opts.manual ? { manual: true as const } : {}) };
  if (!opts.manual) await deps.stores.kv.set(key, JSON.stringify({ ...base, ok: false, status: 0, sending: true } satisfies DigestSend));
  const r = s.url ? await postDigest(s.url, text) : { ok: false, status: 0, error: "No channel address saved" };
  const rec: DigestSend = { ...base, ok: r.ok, status: r.status, ...(r.error ? { error: r.error } : {}) };
  await deps.stores.kv.set(key, JSON.stringify(rec)).catch((err) => deps.log.warn({ event: "digest_record_failed", err: String(err) }, "could not record the digest send"));
  if (!r.ok) deps.log.warn({ event: "digest_send_failed", status: r.status, error: r.error, tries }, "the manager digest was not delivered");
  return { ...rec, text };
}

/** managerDigest job: from 9:00 India time, once a day; a failed send is tried again on the next runs, at most 3 times a day. */
export async function digestTick(deps: Deps): Promise<{ sent: boolean; ok?: boolean }> {
  const s = await loadDigestSettings(deps);
  if (!s.enabled || !s.url) return { sent: false };
  const now = deps.clock.now();
  if (istHour(now) < DIGEST_HOUR_IST) return { sent: false };
  const last = await readSend(deps, DIGEST_LAST_KEY);
  if (last?.day === istDay(now)) {
    if (last.ok || last.tries >= MAX_TRIES_PER_DAY) return { sent: false };
    if (last.sending && now.getTime() - Date.parse(last.at) < SENDING_GRACE_MS) return { sent: false };
  }
  const r = await sendDigest(deps);
  return { sent: true, ok: r.ok };
}

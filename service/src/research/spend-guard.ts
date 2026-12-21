/**
 * Spend guard for AI research.
 *  - monthSpend: this month's estimated AI dollars against the budget, research calls against the monthly limit, and where the
 *    month is heading at the current rate.
 *  - spendGuardCheck (hourly job): one warning when 70% is reached and one at 90%, to the alert channel and the activity log.
 * The pause switch lives in pause.ts. Dollars are an estimate at list prices, so they can differ from the invoice. They come from
 * the AI spend log (services/ai-spend.ts), which every AI call writes to: research, fact checks, the weekly accuracy check,
 * briefs, outreach drafts, call notes and batch research (tokens at half price). For the part of the month before the log
 * started, the usage stored on each research run is used (research and its fact check only).
 */
import type { Deps } from "../deps.js";
import type { AiSpendSum, LlmUsage } from "../ports/index.js";
import { logActivity } from "../services/activity.js";
import { monthRange, researchUsedThisMonth } from "./orchestrator.js";

/** List prices, $ per million tokens (cache write 1.25x input, cache read 0.1x input) + $10 per 1,000 web searches. */
const PRICES: Array<[RegExp, { in: number; out: number }]> = [
  [/haiku-5-5/, { in: 0.1, out: 0.5 }],
  [/gemini-4-hydrogen/, { in: 1.5, out: 7.5 }],
  [/sonnet-5/, { in: 2, out: 10 }],
  [/opus-5-5/, { in: 4, out: 20 }],
  [/opus/, { in: 5, out: 25 }],
  [/fable/, { in: 10, out: 50 }],
];
export type SpendUsage = LlmUsage & { model: string; batch?: boolean };
/** Batch answers: tokens at half price (web searches are not discounted). */
export function usageUsd(u: SpendUsage): number {
  const p = PRICES.find(([re]) => re.test(u.model))?.[1] ?? { in: 2, out: 10 };
  const tokens = (u.inputTokens * p.in + u.cacheWriteTokens * p.in * 1.25 + u.cacheReadTokens * p.in * 0.1 + u.outputTokens * p.out) / 1e6;
  return tokens * (u.batch ? 0.5 : 1) + u.webSearches * 0.01;
}

/** What the money went on, for the Overview. Unknown tasks count as "other". */
export const SPEND_FEATURES = ["research", "batch", "factcheck", "brief", "draft", "callNotes", "other"] as const;
export type SpendFeature = (typeof SPEND_FEATURES)[number];
const FEATURE_OF: Record<string, SpendFeature> = {
  lead_research: "research", lead_research_batch: "batch", lead_factcheck: "factcheck", lead_factcheck_strong: "factcheck", lead_job_check: "factcheck",
  brief: "brief", outreach_draft: "draft", discovery_extraction: "callNotes",
};
export const featureOf = (task: string): SpendFeature => FEATURE_OF[task] ?? "other";

export interface MonthUsage {
  /** Each row with what it was for; task is the AI task name (lead_research for runs from before the spend log). */
  usage: Array<SpendUsage & { feature: SpendFeature; task: string }>;
  /** Dollars per feature, largest first; features with no spend are left out. */
  byFeature: Array<{ feature: SpendFeature; usd: number }>;
  /** When the spend log started, if that is inside this month (earlier days come from the research runs). */
  logSince: string | null;
}

/** This month's AI usage: the spend log, plus the research runs' own usage for the part of the month before the log started. */
export async function monthUsage(deps: Pick<Deps, "stores" | "clock">, now = deps.clock.now()): Promise<MonthUsage> {
  const [fromDay, toDay] = monthRange(now);
  const from = `${fromDay}T00:00:00.000Z`, to = `${toDay}T00:00:00.000Z`;
  const log = deps.stores.aiSpend;
  const first = log ? await log.firstAt() : null;
  // Before the log started: research runs only. Kept inside the month, so a month wholly before the log is not read past its end.
  const cut = first === null || Date.parse(first) >= Date.parse(to) ? to : Date.parse(first) > Date.parse(from) ? first : from;
  const [older, logged] = await Promise.all([
    Date.parse(cut) > Date.parse(from) ? deps.stores.research.overview(from, cut, 0).then((o) => o.usage) : Promise.resolve([]),
    log && first !== null ? log.summary(cut, to) : Promise.resolve([] as AiSpendSum[]),
  ]);
  const usage: Array<SpendUsage & { feature: SpendFeature; task: string }> = [
    ...older.map((u) => ({ ...u, feature: "research" as const, task: "lead_research" })),
    ...logged.map((u) => ({ ...u, feature: featureOf(u.task) })),
  ];
  const sums = new Map<SpendFeature, number>();
  for (const u of usage) sums.set(u.feature, (sums.get(u.feature) ?? 0) + usageUsd(u));
  const byFeature = SPEND_FEATURES.filter((f) => (sums.get(f) ?? 0) >= 0.005)
    .map((f) => ({ feature: f, usd: Math.round(sums.get(f)! * 100) / 100 }))
    .sort((a, b) => b.usd - a.usd);
  return { usage, byFeature, logSince: first !== null && Date.parse(first) > Date.parse(from) ? first : null };
}

/** Warn when the month's spend, or the month's research calls, reach these shares of their limit. */
export const WARN_LEVELS = [70, 90] as const;
export type WarnLevel = 0 | (typeof WARN_LEVELS)[number];
/** No projection in the first days of a month: two days of data say little about thirty. */
const PROJECT_AFTER_MS = 2 * 86_400_000;

export interface MonthSpend {
  /** yyyy-MM (UTC). */
  month: string;
  aiUsd: number; budgetUsd: number;
  researchCalls: number; researchCap: number;
  /** Month-end AI dollars at the rate so far; null early in the month. */
  projectedUsd: number | null;
  /** Share of the budget and of the call limit used, in percent (null when that limit is 0). */
  pctBudget: number | null; pctCalls: number | null;
  /** Highest warning level reached by either measure. */
  level: WarnLevel;
}

export const levelOf = (pct: number): WarnLevel => (pct >= 90 ? 90 : pct >= 70 ? 70 : 0);

/** Spend so far, scaled to the whole month. Null before PROJECT_AFTER_MS of the month have passed. */
export function projectMonthEnd(spent: number, now: Date): number | null {
  const [from, to] = monthRange(now);
  const start = Date.parse(`${from}T00:00:00.000Z`), end = Date.parse(`${to}T00:00:00.000Z`);
  const elapsed = now.getTime() - start;
  if (elapsed < PROJECT_AFTER_MS || end <= start) return null;
  return Math.round((spent / Math.min(1, elapsed / (end - start))) * 100) / 100;
}

/** Pure: the figures from this month's usage rows and call count. */
export function spendFigures(usage: SpendUsage[], researchCalls: number, cfg: { monthlyBudgetUsd: number; monthlyCap: number }, now: Date): MonthSpend {
  const aiUsd = Math.round(usage.reduce((s, u) => s + usageUsd(u), 0) * 100) / 100;
  const pctBudget = cfg.monthlyBudgetUsd > 0 ? Math.round((aiUsd / cfg.monthlyBudgetUsd) * 100) : null;
  const pctCalls = cfg.monthlyCap > 0 ? Math.round((researchCalls / cfg.monthlyCap) * 100) : null;
  return {
    month: monthRange(now)[0].slice(0, 7), aiUsd, budgetUsd: cfg.monthlyBudgetUsd, researchCalls, researchCap: cfg.monthlyCap,
    projectedUsd: projectMonthEnd(aiUsd, now), pctBudget, pctCalls, level: levelOf(Math.max(pctBudget ?? 0, pctCalls ?? 0)),
  };
}

export async function monthSpend(deps: Pick<Deps, "stores" | "clock" | "config">): Promise<MonthSpend> {
  const now = deps.clock.now();
  const [fromDay, toDay] = monthRange(now);
  const [u, used] = await Promise.all([monthUsage(deps, now), researchUsedThisMonth(deps)]);
  return spendFigures(u.usage, used, deps.config.enrichment.research, now);
}

const money = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
const count = (n: number) => n.toLocaleString("en-US");

export function warningText(s: MonthSpend): string {
  const top = Math.max(s.pctBudget ?? 0, s.pctCalls ?? 0);
  const parts = [
    s.budgetUsd > 0 ? `${money(s.aiUsd)} of the ${money(s.budgetUsd)} budget` : `${money(s.aiUsd)} spent`,
    s.researchCap > 0 ? `${count(s.researchCalls)} of ${count(s.researchCap)} research calls` : `${count(s.researchCalls)} research calls`,
  ];
  return `AI use has reached ${top}% of this month's limit: ${parts.join(", ")}.`
    + (s.projectedUsd !== null ? ` At this pace the month would end near ${money(s.projectedUsd)} (a rough estimate).` : "")
    + (s.researchCap > 0 ? " New research stops by itself when the call limit is reached." : "")
    + " A manager can pause research on the Overview page.";
}

const warnedKey = (month: string) => `spendguard:warned:${month}`;

/**
 * Hourly: warns once per level per month. The level is saved before the message goes out, so a failing alert channel never
 * repeats the warning every hour (the activity log still has it).
 */
export async function spendGuardCheck(deps: Deps): Promise<{ level: WarnLevel; warned: boolean; aiUsd: number; pct: number }> {
  const s = await monthSpend(deps);
  const pct = Math.max(s.pctBudget ?? 0, s.pctCalls ?? 0);
  const already = Number(await deps.stores.kv.get(warnedKey(s.month))) || 0;
  if (s.level <= already) return { level: s.level, warned: false, aiUsd: s.aiUsd, pct };
  await deps.stores.kv.set(warnedKey(s.month), String(s.level));
  const msg = warningText(s);
  deps.log.warn({ event: "spend_guard_warning", level: s.level, aiUsd: s.aiUsd, budgetUsd: s.budgetUsd, researchCalls: s.researchCalls, researchCap: s.researchCap }, msg);
  await logActivity(deps, { actorType: "system", actorId: "spend-guard", actorName: "Sales OS", action: "research.spend_warning", label: msg,
    details: { level: s.level, aiUsd: s.aiUsd, budgetUsd: s.budgetUsd, researchCalls: s.researchCalls, researchCap: s.researchCap, projectedUsd: s.projectedUsd } });
  // One message to the alert channel (not one per person: the webhook posts to a single channel).
  await (async () => deps.notifier.notify("all-managers", msg, `${deps.env.CONSOLE_BASE_URL}/team-report?tab=research`))().catch(() => undefined);
  return { level: s.level, warned: true, aiUsd: s.aiUsd, pct };
}

/**
 * Monthly spend limit per AI API key (Anthropic keys only; Apollo, Clay and the rest of the app are not affected).
 *   - every AI call adds its estimated cost to that key's spend for the month (UTC);
 *   - a key at its limit is not used; when every key is at its limit, AI calls stop with AiBudgetError;
 *   - anyone can ask for more ("Request more"); an admin approves (the key's limit goes up) or rejects;
 *   - an admin can set each key's limit directly. Default limit: enrichment.research.keyMonthlyLimitUsd.
 * State lives in the kv store. Amounts are estimates from token usage at list prices.
 */
import type { Clock, KvStore } from "../ports/index.js";

export interface KeyBudget { label: string; spentUsd: number; limitUsd: number; blocked: boolean }
export interface BudgetRequest {
  id: string; label: string; amountUsd: number; note?: string; by: string; byName?: string; at: string;
  status: "pending" | "approved" | "rejected"; decidedBy?: string; decidedAt?: string; newLimitUsd?: number;
}
const REQ_KEY = "aibudget:requests";
const round = (n: number) => Math.round(n * 10_000) / 10_000;
const locks = new Map<string, Promise<unknown>>();
const serial = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
  const run = (locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  locks.set(key, run);
  return run;
};

export class AiBudget {
  constructor(private kv: () => KvStore, private clock: Clock, private defaultLimitUsd: number) {}
  private month(): string { return this.clock.now().toISOString().slice(0, 7); }
  private num = async (key: string): Promise<number | null> => { const v = await this.kv().get(key); const n = v === null || v === "" ? NaN : Number(v); return Number.isFinite(n) ? n : null; };

  async spent(label: string): Promise<number> { return (await this.num(`aibudget:spend:${this.month()}:${label}`)) ?? 0; }
  async limit(label: string): Promise<number> { return (await this.num(`aibudget:limit:${label}`)) ?? this.defaultLimitUsd; }
  async blocked(label: string): Promise<boolean> { return (await this.spent(label)) >= (await this.limit(label)); }
  /** Adds one call's cost to the key's spend this month. */
  add(label: string, usd: number): Promise<void> {
    if (!(usd > 0)) return Promise.resolve();
    const key = `aibudget:spend:${this.month()}:${label}`;
    return serial(key, async () => { await this.kv().set(key, String(round(((await this.num(key)) ?? 0) + usd))); });
  }
  async setLimit(label: string, usd: number): Promise<void> { await this.kv().set(`aibudget:limit:${label}`, String(round(Math.max(0, usd)))); }
  async status(labels: string[]): Promise<KeyBudget[]> {
    return Promise.all(labels.map(async (label) => { const [spentUsd, limitUsd] = await Promise.all([this.spent(label), this.limit(label)]); return { label, spentUsd: Math.round(spentUsd * 100) / 100, limitUsd, blocked: spentUsd >= limitUsd }; }));
  }
  /** True when no key has budget left (or there are no keys to check: then the call itself decides). */
  async allBlocked(labels: string[]): Promise<boolean> {
    if (!labels.length) return false;
    for (const l of labels) if (!(await this.blocked(l))) return false;
    return true;
  }

  async requests(): Promise<BudgetRequest[]> {
    try { return JSON.parse((await this.kv().get(REQ_KEY)) || "[]") as BudgetRequest[]; } catch { return []; }
  }
  createRequest(r: { label: string; amountUsd: number; note?: string; by: string; byName?: string }): Promise<BudgetRequest> {
    return serial(REQ_KEY, async () => {
      const all = await this.requests();
      const req: BudgetRequest = { id: `br_${this.clock.now().getTime().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`, label: r.label, amountUsd: round(r.amountUsd),
        ...(r.note ? { note: r.note } : {}), by: r.by, ...(r.byName ? { byName: r.byName } : {}), at: this.clock.now().toISOString(), status: "pending" };
      // Newest first; old decided requests are trimmed.
      await this.kv().set(REQ_KEY, JSON.stringify([req, ...all].slice(0, 200)));
      return req;
    });
  }
  /** Approve: the key's limit rises by the approved amount (the admin may change the amount). Reject: nothing changes. */
  decide(id: string, d: { decision: "approve" | "reject"; by: string; amountUsd?: number }): Promise<BudgetRequest | null> {
    return serial(REQ_KEY, async () => {
      const all = await this.requests();
      const req = all.find((x) => x.id === id);
      if (!req || req.status !== "pending") return null;
      req.status = d.decision === "approve" ? "approved" : "rejected";
      req.decidedBy = d.by; req.decidedAt = this.clock.now().toISOString();
      if (d.decision === "approve") {
        const amount = d.amountUsd !== undefined && d.amountUsd > 0 ? d.amountUsd : req.amountUsd;
        req.amountUsd = round(amount);
        // Raise from whichever is higher (limit or what is already spent), so the approved amount is really usable.
        req.newLimitUsd = round(Math.max(await this.limit(req.label), await this.spent(req.label)) + amount);
        await this.setLimit(req.label, req.newLimitUsd);
      }
      await this.kv().set(REQ_KEY, JSON.stringify(all));
      return req;
    });
  }
}

/**
 * LLM key failover: the ordered key list (from env), shared "exhausted" marks (kv store, so every instance sees them),
 * credit-error detection and the switch alert.
 *
 * Marks: kv `llmkeys:out:<label>` = ISO time the key ran out of credit ("" = fine), and `llmkeys:why:<label>` = why it stopped
 * (JSON KeyStop: no credit left, or a spending limit set on the account, with the date Anthropic gives it back). A marked key is skipped for 24 h; after
 * that the next call re-probes it (the mark is refreshed first, so it is probed at most once a day). `llmkeys:month` holds
 * the UTC month the marks belong to; on the first read in a new month every mark is cleared.
 */
import type { EnvConfig } from "../../config/schema.js";
import type { Clock, CrmPort, KvStore, Logger, Notifier, Stores } from "../../ports/index.js";
import type { RecordRef } from "../../schemas/canonical.js";

export interface LlmKeyDef { label: string; apiKey: string; workspaceId?: string }

const has = (v?: string): v is string => typeof v === "string" && v.trim().length > 0;
export const PROBE_AFTER_MS = 24 * 3600 * 1000;

/** Raised (by adapters) or detected (isCreditError) when a key has no credit / quota left. */
export class LlmCreditError extends Error {
  constructor(message: string, public readonly detail?: unknown) { super(message); this.name = "LlmCreditError"; }
}

/** Credit / billing / quota exhaustion (never an ordinary 429 rate limit or a 5xx). */
export function isCreditError(err: unknown): boolean {
  if (err instanceof LlmCreditError || (err as Error)?.name === "LlmCreditError") return true;
  const e = err as { status?: number; message?: string } | null;
  const msg = String(e?.message ?? "");
  if (e?.status === 402) return true;
  if (e?.status === 400) return /credit balance (is )?too low|billing|usage limits?/i.test(msg);
  return false;
}

/** Why a key stopped: no credit left, or a spending limit someone set on the account ("You have reached your specified API
 *  usage limits. You will regain access on 2027-01-01 at 00:00 UTC."), which comes back by itself on that date. */
export interface KeyStop { kind: "credit" | "limit"; until?: string }
export function keyStop(err: unknown): KeyStop {
  const msg = String((err as Error | null)?.message ?? err ?? "");
  if (!/usage limits?/i.test(msg)) return { kind: "credit" };
  const m = /regain access on (\d{4}-\d{2}-\d{2})(?: at (\d{2}:\d{2}))?/i.exec(msg);
  return { kind: "limit", ...(m ? { until: `${m[1]}T${m[2] ?? "00:00"}:00.000Z` } : {}) };
}

type KeyEnv = Pick<EnvConfig, "ANTHROPIC_API_KEY" | "ANTHROPIC_WORKSPACE_ID" | "ANTHROPIC_API_KEY_2" | "ANTHROPIC_WORKSPACE_ID_2">;

/** All configured keys, in default order: Anthropic 1, Anthropic 2. */
export function llmKeyDefs(env: KeyEnv): LlmKeyDef[] {
  const out: LlmKeyDef[] = [];
  if (has(env.ANTHROPIC_API_KEY)) out.push({ label: "anthropic-1", apiKey: env.ANTHROPIC_API_KEY, ...(has(env.ANTHROPIC_WORKSPACE_ID) ? { workspaceId: env.ANTHROPIC_WORKSPACE_ID } : {}) });
  // The second key is a fallback for the primary: without a primary key AI is off, so no keys.
  if (out.length && has(env.ANTHROPIC_API_KEY_2)) out.push({ label: "anthropic-2", apiKey: env.ANTHROPIC_API_KEY_2, ...(has(env.ANTHROPIC_WORKSPACE_ID_2) ? { workspaceId: env.ANTHROPIC_WORKSPACE_ID_2 } : {}) });
  return out;
}

/** Keys that may serve a task, in order (every task uses the Anthropic keys). */
export function keysForTask(defs: LlmKeyDef[], _task: string): LlmKeyDef[] {
  return defs;
}

export type KeyDecision = "ok" | "probe" | "skip";

export class KeyState {
  constructor(private kv: () => KvStore, private clock: Clock, private labels: string[]) {}
  private month(): string { return this.clock.now().toISOString().slice(0, 7); }

  /** Clears every mark when the UTC month changed since the marks were written. */
  private async rollMonth(): Promise<void> {
    const kv = this.kv(), m = this.month();
    const stored = await kv.get("llmkeys:month");
    if (stored === m) return;
    if (stored) for (const l of this.labels) { await kv.set(`llmkeys:out:${l}`, ""); await kv.set(`llmkeys:why:${l}`, ""); }
    await kv.set("llmkeys:month", m);
  }
  async exhaustedAt(label: string): Promise<string | null> {
    await this.rollMonth();
    return (await this.kv().get(`llmkeys:out:${label}`)) || null;
  }
  async decide(label: string): Promise<KeyDecision> {
    const at = await this.exhaustedAt(label);
    if (!at) return "ok";
    return this.clock.now().getTime() - new Date(at).getTime() >= PROBE_AFTER_MS ? "probe" : "skip";
  }
  /** Sets the mark to now (also done before a re-probe so other instances skip the key meanwhile), and why, when known. */
  async mark(label: string, stop?: KeyStop): Promise<void> {
    await this.kv().set(`llmkeys:out:${label}`, this.clock.now().toISOString());
    if (stop) await this.note(label, stop);
  }
  /** Records why a marked key stopped (a re-probe can find a spending limit where there was no credit before). */
  async note(label: string, stop: KeyStop): Promise<void> { await this.kv().set(`llmkeys:why:${label}`, JSON.stringify(stop)); }
  async clear(label: string): Promise<void> {
    if (await this.exhaustedAt(label)) await this.kv().set(`llmkeys:out:${label}`, "");
    if (await this.kv().get(`llmkeys:why:${label}`)) await this.kv().set(`llmkeys:why:${label}`, "");
  }
  async stop(label: string): Promise<KeyStop | null> {
    if (!(await this.exhaustedAt(label))) return null;
    try { return JSON.parse((await this.kv().get(`llmkeys:why:${label}`)) || "null") as KeyStop | null; } catch { return null; }
  }
  async status(): Promise<Array<{ label: string; exhaustedAt: string | null; nextProbeAt: string | null; stop: KeyStop | null }>> {
    const out = [];
    for (const label of this.labels) {
      const at = await this.exhaustedAt(label);
      out.push({ label, exhaustedAt: at, nextProbeAt: at ? new Date(new Date(at).getTime() + PROBE_AFTER_MS).toISOString() : null, stop: await this.stop(label) });
    }
    return out;
  }
}

export interface SwitchEvent { from: string; to: string | null; reason: string; stop?: KeyStop }

/** "is out of credit" / "reached its spending limit (back on 2027-01-01)". */
export function stopWords(stop?: KeyStop | null): string {
  return stop?.kind === "limit" ? `reached its spending limit${stop.until ? ` (back on ${stop.until.slice(0, 10)})` : ""}` : "is out of credit";
}

/** Warn log + audit entry + notification to every active ops_admin when a key runs out of credit or reaches its spending limit. Never throws. */
export function makeSwitchAlert(d: { crm: () => CrmPort; notifier: () => Notifier; stores: () => Stores; log: Logger; env: Pick<EnvConfig, "PUBLIC_BASE_URL" | "WORKFLOW_VERSION"> }): (e: SwitchEvent) => Promise<void> {
  return async (e) => {
    const msg = e.to ? `AI key "${e.from}" ${stopWords(e.stop)}; now using "${e.to}".` : `AI key "${e.from}" ${stopWords(e.stop)} and no other AI key works, so all AI features (research, fact checks, briefs) have stopped. Fix a key (for example add credit), then press "Try the keys now" on the Admin page.`;
    d.log.warn({ from: e.from, to: e.to, reason: e.reason.slice(0, 200) }, `llm key failover: ${msg}`);
    try {
      await d.stores().audit.append({
        record: { type: "system", id: "llm_keys" } as unknown as RecordRef, action: "llm_key_switch",
        fields: { activeKey: { before: e.from, after: e.to } }, source: "system", workflowVersion: d.env.WORKFLOW_VERSION,
        actorType: "system", actorId: "llm-failover", reason: `${msg} (${e.reason.slice(0, 160)})`,
      });
    } catch (err) { d.log.warn({ err: String(err) }, "llm key failover: audit write failed"); }
    try {
      const users = (await d.crm().listUsers()).filter((u) => u.role === "ops_admin" && u.active !== false);
      for (const u of users) await d.notifier().notify(u.id, msg, `${d.env.PUBLIC_BASE_URL}/#/ops`).catch(() => undefined);
    } catch (err) { d.log.warn({ err: String(err) }, "llm key failover: notification failed"); }
  };
}

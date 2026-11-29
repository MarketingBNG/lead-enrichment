/**
 * Event dispatcher (spec §12, §14): validate -> dedupe on idempotency key -> run handler with
 * bounded exponential backoff -> dead-letter on exhaustion. OutcomeUnknownError is never retried.
 */
import type { Deps, Handler } from "../deps.js";
import { EventEnvelope, type EventType } from "../schemas/events.js";
import type { DeadLetter, EventBus } from "../ports/index.js";

export type DispatcherDeps = Omit<Deps, "bus"> & { bus?: EventBus };
export type HandlerRegistry = Partial<Record<EventType, Handler>>;

export interface DispatcherOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export type ProcessOutcome =
  | { status: "done"; eventId: string; attempts: number }
  | { status: "skipped_duplicate"; eventId: string }
  | { status: "retry_scheduled"; eventId: string; attempts: number; delayMs: number }
  | { status: "dead_lettered"; eventId: string; reason: string; deadLetterId: string };

export interface Dispatcher {
  process(envelope: unknown): Promise<ProcessOutcome>;
  /** Continues an event whose retry was scheduled on the bus (see RetryingBus), after `attempts` tries. */
  resume(envelope: EventEnvelope, attempts: number): Promise<ProcessOutcome>;
  replay(deadLetterId: string): Promise<ProcessOutcome>;
  /**
   * Dead-letters events left in received/processing/failed for longer than `olderThanMs`
   * (process interrupted by a crash, deploy or store outage), so they surface in /ops/dead-letters
   * and can be replayed. The threshold must exceed the longest legitimate backoff.
   */
  sweepStuck(olderThanMs?: number): Promise<{ deadLettered: string[] }>;
  /** Late-binds the bus (the bus needs the dispatcher, and handlers need the bus). */
  setBus(bus: EventBus): void;
}

/**
 * A bus that can deliver an event again later. With it, a failed handler's retry is scheduled on the bus and the worker
 * moves on; without it (memory bus, tests) the dispatcher waits out the delay itself, holding that worker.
 */
export interface RetryingBus extends EventBus {
  scheduleRetry(envelope: EventEnvelope, attempts: number, delayMs: number): Promise<void>;
}
const canRetryLater = (b: EventBus | undefined): b is RetryingBus => !!b && typeof (b as Partial<RetryingBus>).scheduleRetry === "function";

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function errMsg(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}
function isOutcomeUnknown(e: unknown): boolean {
  return e instanceof Error && e.name === "OutcomeUnknownError";
}
function retryAfter(e: unknown): number | undefined {
  if (e instanceof Error && e.name === "TransientError") {
    const v = (e as { retryAfterMs?: unknown }).retryAfterMs;
    return typeof v === "number" ? v : undefined;
  }
  return undefined;
}

export function backoffDelay(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  return Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
}

export function createDispatcher(deps: DispatcherDeps, registry: HandlerRegistry, opts: DispatcherOptions = {}): Dispatcher {
  const maxAttempts = opts.maxAttempts ?? 5;
  const baseDelayMs = opts.baseDelayMs ?? 30_000;
  const maxDelayMs = opts.maxDelayMs ?? 3_600_000;
  const sleep = opts.sleep ?? defaultSleep;
  let bus: EventBus | undefined = deps.bus;

  const handlerDeps = (): Deps => {
    if (!bus) throw new Error("dispatcher: no bus bound (call setBus)");
    return { ...deps, bus } as Deps;
  };

  async function notifyOps(dl: DeadLetter): Promise<void> {
    // Zoho being down is exactly when events dead-letter, so the OPS_ADMIN_EMAILS env list is the fallback (and is always included).
    const targets = new Set<string>((deps.env.OPS_ADMIN_EMAILS ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean));
    try {
      const users = await deps.crm.listUsers();
      for (const u of users) if (u.role === "ops_admin" && u.active !== false) targets.add(u.id);
    } catch (e) {
      deps.log.warn({ err: errMsg(e) }, "could not list users for ops notification; using OPS_ADMIN_EMAILS only");
    }
    if (targets.size === 0) targets.add("ops");
    const link = `${deps.env.PUBLIC_BASE_URL}/#/ops`;
    for (const id of targets) {
      try {
        await deps.notifier.notify(id, `Event ${dl.event.event_type ?? "?"} (${dl.eventId}) dead-lettered: ${dl.reason}`, link);
      } catch (e) {
        deps.log.warn({ err: errMsg(e), userId: id }, "ops notification failed");
      }
    }
  }

  async function deadLetter(env: EventEnvelope, reason: string, known: boolean): Promise<ProcessOutcome> {
    const dl = await deps.stores.deadLetters.add(env, reason);
    if (known) await deps.stores.events.setStatus(env.event_id, "dead_lettered", reason);
    deps.log.error({ eventId: env.event_id, type: env.event_type, reason }, "event dead-lettered");
    await notifyOps(dl);
    return { status: "dead_lettered", eventId: env.event_id, reason, deadLetterId: dl.id };
  }

  /** Any exception outside the handler (store outage etc.) still ends in a dead letter, never a silent stuck claim. */
  async function guarded(env: EventEnvelope, fn: () => Promise<ProcessOutcome>): Promise<ProcessOutcome> {
    try {
      return await fn();
    } catch (e) {
      deps.log.error({ eventId: env.event_id, err: errMsg(e) }, "dispatcher: processing interrupted");
      return deadLetter(env, `processing_error: ${errMsg(e)}`, true);
    }
  }

  async function run(env: EventEnvelope, priorAttempts = 0): Promise<ProcessOutcome> {
    const handler = registry[env.event_type];
    if (!handler) return deadLetter(env, `no_handler: ${env.event_type}`, true);
    // Cutoff uses a per-run counter (carried across scheduled retries): the stored counter is cumulative across replays.
    let attempts = priorAttempts;
    for (;;) {
      attempts++;
      await deps.stores.events.incrementAttempts(env.event_id);
      try {
        await handler(handlerDeps(), env);
        await deps.stores.events.setStatus(env.event_id, "done");
        return { status: "done", eventId: env.event_id, attempts };
      } catch (e) {
        if (isOutcomeUnknown(e)) return deadLetter(env, `outcome_unknown: ${errMsg(e)}`, true);
        await deps.stores.events.setStatus(env.event_id, "failed", errMsg(e));
        if (attempts >= maxAttempts) return deadLetter(env, `max_attempts_exceeded (${attempts}): ${errMsg(e)}`, true);
        const delay = Math.min(maxDelayMs, Math.max(backoffDelay(attempts, baseDelayMs, maxDelayMs), retryAfter(e) ?? 0));
        deps.log.warn({ eventId: env.event_id, attempts, delay, err: errMsg(e) }, "handler failed; retrying");
        if (canRetryLater(bus)) {
          await bus.scheduleRetry(env, attempts, delay);
          return { status: "retry_scheduled", eventId: env.event_id, attempts, delayMs: delay };
        }
        await sleep(delay);
        await deps.stores.events.setStatus(env.event_id, "processing");
      }
    }
  }

  async function process(raw: unknown): Promise<ProcessOutcome> {
    const parsed = EventEnvelope.safeParse(raw);
    if (!parsed.success) {
      const r = (raw ?? {}) as Partial<EventEnvelope>;
      const env = {
        ...r,
        event_id: typeof r.event_id === "string" && r.event_id ? r.event_id : deps.ids.next("evt_invalid"),
        data: r.data ?? {},
      } as EventEnvelope;
      const reason = `invalid_envelope: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`;
      return deadLetter(env, reason, false);
    }
    const env = parsed.data;
    const claimed = await deps.stores.events.claim(env.idempotency_key, env.event_id);
    if (!claimed) {
      const existing = await deps.stores.events.get(env.event_id);
      if (!existing) await deps.stores.events.record(env, "skipped_duplicate");
      deps.log.info({ eventId: env.event_id, key: env.idempotency_key }, "duplicate event skipped");
      return { status: "skipped_duplicate", eventId: env.event_id };
    }
    return guarded(env, async () => {
      await deps.stores.events.record(env, "received");
      await deps.stores.events.record(env, "processing");
      return run(env);
    });
  }

  async function replay(deadLetterId: string): Promise<ProcessOutcome> {
    const dl = await deps.stores.deadLetters.get(deadLetterId);
    if (!dl) throw new Error(`dead letter not found: ${deadLetterId}`);
    // CAS: only one concurrent replay wins.
    if (!(await deps.stores.deadLetters.markReplayed(deadLetterId))) throw new Error(`dead letter already replayed: ${deadLetterId}`);
    try {
      if (dl.event.idempotency_key) await deps.stores.events.release(dl.event.idempotency_key);
      return await process(dl.event);
    } catch (e) {
      // Nothing was re-processed: keep the dead letter replayable.
      await deps.stores.deadLetters.clearReplayed(deadLetterId);
      throw e;
    }
  }

  async function sweepStuck(olderThanMs = 2 * maxDelayMs): Promise<{ deadLettered: string[] }> {
    const cutoff = deps.clock.now().getTime() - olderThanMs;
    const out: string[] = [];
    for (const status of ["received", "processing", "failed"] as const) {
      for (const ev of await deps.stores.events.list({ status, limit: 500 })) {
        if (Date.parse(ev.updatedAt) >= cutoff) continue;
        const { status: _s, attempts: _a, lastError, updatedAt: _u, ...env } = ev;
        await deadLetter(env as EventEnvelope, `stuck_${status}: ${lastError ?? "processing interrupted"}`, true);
        out.push(ev.event_id);
      }
    }
    return { deadLettered: out };
  }

  async function resume(env: EventEnvelope, attempts: number): Promise<ProcessOutcome> {
    return guarded(env, async () => {
      const cur = await deps.stores.events.get(env.event_id);
      // Already finished or dead-lettered (e.g. replayed by ops meanwhile): nothing to do.
      if (cur && (cur.status === "done" || cur.status === "dead_lettered")) return { status: "skipped_duplicate", eventId: env.event_id };
      await deps.stores.events.setStatus(env.event_id, "processing");
      return run(env, attempts);
    });
  }

  return { process, resume, replay, sweepStuck, setBus: (b) => { bus = b; } };
}

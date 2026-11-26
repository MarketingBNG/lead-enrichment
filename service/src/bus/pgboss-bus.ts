/** Durable bus on pg-boss 10. The dispatcher owns retries and dedupe; singletonKey avoids duplicate queued jobs. */
import PgBoss from "pg-boss";
import type { EventEnvelope } from "../schemas/events.js";
import type { Logger } from "../ports/index.js";
import type { Dispatcher, RetryingBus } from "./dispatcher.js";

export const EVENTS_QUEUE = "sales-os-events";
/** Everything that is not backfill (new leads, on-demand, calls) runs here on its own workers, so bulk backfill can never take every worker. */
export const FAST_QUEUE = "sales-os-events-fast";

export interface PgBossBusOptions {
  connectionString: string;
  dispatcher: Dispatcher;
  log: Logger;
  batchSize?: number;
  /**
   * Parallel workers on the events queue (default 4). A failing handler waits out its retry delay (up to 5 minutes) inside
   * its worker; with a single worker that wait held up every other event (research, enrichment) behind it.
   */
  workers?: number;
  /** Workers reserved for the fast queue (default 2). */
  fastWorkers?: number;
  /** Inject a pre-built instance (tests). */
  boss?: PgBoss;
}

export class PgBossBus implements RetryingBus {
  private boss: PgBoss;
  private started = false;

  constructor(private opts: PgBossBusOptions) {
    this.boss = opts.boss ?? new PgBoss(opts.connectionString);
    this.boss.on("error", (err) => opts.log.error({ err: String(err) }, "pg-boss error"));
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.boss.start();
    await this.boss.createQueue(EVENTS_QUEUE);
    await this.boss.createQueue(FAST_QUEUE);
    const handle = async (jobs: PgBoss.Job<EventEnvelope>[]) => {
      for (const job of jobs) {
        const d = job.data as unknown as { retryOf?: EventEnvelope; attempts?: number };
        if (d.retryOf) await this.opts.dispatcher.resume(d.retryOf, d.attempts ?? 0);
        else await this.opts.dispatcher.process(job.data);
      }
    };
    // Main queue: backfill (and anything queued there before the fast queue existed). Fast queue: checked every second.
    for (let i = 0; i < Math.max(1, this.opts.workers ?? 4); i++) {
      await this.boss.work<EventEnvelope>(EVENTS_QUEUE, { batchSize: this.opts.batchSize ?? 1 }, handle);
    }
    for (let i = 0; i < Math.max(1, this.opts.fastWorkers ?? 2); i++) {
      await this.boss.work<EventEnvelope>(FAST_QUEUE, { batchSize: 1, pollingIntervalSeconds: 1 }, handle);
    }
    this.started = true;
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    await this.boss.stop({ graceful: true });
    this.started = false;
  }

  async publish(e: EventEnvelope): Promise<void> {
    if (!this.started) throw new Error("PgBossBus.publish before start()");
    // retryLimit 0: the dispatcher does bounded retries and dead-lettering itself.
    await this.boss.send(queueFor(e), e as unknown as object, { singletonKey: e.idempotency_key, retryLimit: 0, priority: eventPriority(e) });
  }

  /** Delivers the event again after `delayMs` (the dispatcher's retry), without holding a worker while waiting. */
  async scheduleRetry(e: EventEnvelope, attempts: number, delayMs: number): Promise<void> {
    await this.boss.send(queueFor(e), { retryOf: e, attempts }, { startAfter: Math.max(1, Math.ceil(delayMs / 1000)), retryLimit: 0, priority: eventPriority(e) });
  }
}

/**
 * Queue order (pg-boss: higher first). Backfill research/enrichment can queue hundreds of jobs and used to make new Zoho
 * leads wait up to 10 minutes; everything else (new leads, on-demand, calls) goes ahead of it.
 */
export function eventPriority(e: EventEnvelope): number {
  const reason = (e.data as { reason?: unknown } | undefined)?.reason;
  return reason === "backfill" ? 0 : 10;
}

/** Backfill goes to the main queue; everything else to the fast queue with its own workers. */
export function queueFor(e: EventEnvelope): string {
  return eventPriority(e) === 0 ? EVENTS_QUEUE : FAST_QUEUE;
}

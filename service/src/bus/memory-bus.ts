/** In-process bus for tests and memory mode. publish() enqueues; drain() processes until empty. */
import type { EventEnvelope } from "../schemas/events.js";
import type { EventBus, Logger } from "../ports/index.js";
import type { Dispatcher, ProcessOutcome } from "./dispatcher.js";

export interface MemoryBusOptions {
  /** Process published events automatically in the background (dev server). Tests leave this off. */
  autoDrain?: boolean;
  /** Loop guard: max events processed by one drain(). */
  maxEvents?: number;
  log?: Logger;
}

export class MemoryBus implements EventBus {
  readonly queue: EventEnvelope[] = [];
  readonly published: EventEnvelope[] = [];
  readonly outcomes: ProcessOutcome[] = [];
  private draining: Promise<ProcessOutcome[]> | null = null;

  constructor(private dispatcher: Dispatcher, private opts: MemoryBusOptions = {}) {}

  async publish(e: EventEnvelope): Promise<void> {
    this.queue.push(e);
    this.published.push(e);
    if (this.opts.autoDrain && !this.draining) {
      void this.drain().catch((err) => this.opts.log?.error({ err: String(err) }, "memory bus drain failed"));
    }
  }

  /** Processes queued events, including ones handlers publish while draining. */
  async drain(): Promise<ProcessOutcome[]> {
    if (this.draining) return this.draining;
    const max = this.opts.maxEvents ?? 1000;
    this.draining = (async () => {
      const out: ProcessOutcome[] = [];
      let n = 0;
      while (this.queue.length) {
        if (++n > max) throw new Error(`MemoryBus loop guard: more than ${max} events in one drain`);
        const r = await this.dispatcher.process(this.queue.shift()!);
        out.push(r);
        this.outcomes.push(r);
      }
      return out;
    })();
    try {
      return await this.draining;
    } finally {
      this.draining = null;
    }
  }
}

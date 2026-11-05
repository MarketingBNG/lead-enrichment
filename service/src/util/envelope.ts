/** Builds canonical event envelopes (spec §12.1). Time and ids come from injected deps. */
import type { RecordRef } from "../schemas/canonical.js";
import type { EventEnvelope, EventSource, EventType } from "../schemas/events.js";
import type { Clock, IdGen } from "../ports/index.js";

export interface MakeEventArgs {
  type: EventType;
  source: EventSource;
  object: RecordRef;
  /** Idempotency key: must be deterministic for the same real-world occurrence. */
  key: string;
  data?: Record<string, unknown>;
}

export function makeEvent(deps: { clock: Clock; ids: IdGen }, a: MakeEventArgs): EventEnvelope {
  return {
    event_id: deps.ids.next("evt"),
    event_type: a.type,
    occurred_at: deps.clock.now().toISOString(),
    source: a.source,
    object_type: a.object.type,
    object_id: a.object.id,
    idempotency_key: a.key,
    payload_version: "1.0",
    data: a.data ?? {},
  };
}

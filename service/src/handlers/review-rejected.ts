/** Internal audit event "review.rejected": recorded by the dispatcher; the handler only logs. */
import type { Handler } from "../deps.js";

export const handle: Handler = async (deps, event) => {
  deps.log.info({ eventId: event.event_id, type: event.event_type, object: `${event.object_type}:${event.object_id}` }, "review.rejected");
};

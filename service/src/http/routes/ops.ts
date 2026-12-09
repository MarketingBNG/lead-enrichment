/** Ops routes (ops_admin): dead letters, replay, event summary. */
import type { FastifyInstance } from "fastify";
import { rate } from "../../core/index.js";
import { keysForTask, KeyState, llmKeyDefs } from "../../adapters/llm/keys.js";
import type { Deps } from "../../deps.js";
import { EventStatus } from "../../schemas/events.js";
import { creditFailedLeadIds } from "../../research/credit-retry.js";
import { cutShortTooMany, researchAnswerCount, truncationCount } from "../../research/truncation.js";
import { convertedMirrorCheck } from "../../services/lead-mirror.js";
import { requireRole } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";

const COUNT_LIMIT = 100_000;

/** Counts events per status: one grouped query when the store supports it, else the (capped) list fallback. */
export async function eventsByStatus(deps: Pick<Deps, "stores">): Promise<Record<EventStatus, number>> {
  const out = {} as Record<EventStatus, number>;
  const grouped = await deps.stores.events.countByStatus?.();
  for (const s of EventStatus.options) {
    out[s] = grouped ? (grouped[s] ?? 0) : (await deps.stores.events.list({ status: s, limit: COUNT_LIMIT })).length;
  }
  return out;
}

export function registerOps(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps, dispatcher } = ctx;
  const ops = { preHandler: requireRole("ops_admin") };

  // Every unreplayed dead letter (so none is hidden behind newer ones), then the 50 most recent replayed ones as history.
  api.get("/ops/dead-letters", ops, async () => {
    const [pending, replayed] = await Promise.all([deps.stores.deadLetters.list(COUNT_LIMIT, { pending: true }), deps.stores.deadLetters.list(50, { pending: false })]);
    return [...pending, ...replayed];
  });

  api.post<{ Params: { id: string } }>("/ops/dead-letters/:id/replay", ops, async (req) => {
    const dl = await deps.stores.deadLetters.get(req.params.id);
    if (!dl) throw new HttpError(404, "not_found");
    if (dl.replayedAt) throw new HttpError(409, "This failed event was already sent again.");
    deps.log.info({ deadLetterId: dl.id, eventId: dl.eventId, by: req.user?.id }, "dead letter replay requested");
    const outcome = await dispatcher.replay(dl.id);
    return { outcome };
  });

  /** Which LLM API key is serving now, and which are out of credit (and until when they are skipped). Labels only, never keys. */
  api.get("/ops/llm-keys", { preHandler: requireRole("ops_admin", "manager") }, async () => {
    const defs = llmKeyDefs(deps.env);
    const status = await new KeyState(() => deps.stores.kv, deps.clock, defs.map((d) => d.label)).status();
    const usable = (task: string) => keysForTask(defs, task).find((k) => {
      const s = status.find((x) => x.label === k.label);
      return !s?.exhaustedAt || new Date(s.nextProbeAt!).getTime() <= deps.clock.now().getTime();
    })?.label ?? null;
    return {
      activeResearch: usable("lead_research"), activeOther: usable("other"),
      keys: status,
    };
  });

  /** After a credit top-up: try every key again now instead of waiting up to 24 h for the next probe. A key still out of credit
   *  is marked again by the next AI call. */
  api.post("/ops/llm-keys/retry", ops, async (req) => {
    const defs = llmKeyDefs(deps.env);
    const state = new KeyState(() => deps.stores.kv, deps.clock, defs.map((d) => d.label));
    const cleared: string[] = [];
    for (const d of defs) if (await state.exhaustedAt(d.label)) { await state.clear(d.label); cleared.push(d.label); }
    deps.log.info({ by: req.user?.id, cleared }, "llm keys: retry asked after a credit top-up");
    return { cleared };
  });

  api.get("/ops/summary", ops, async () => {
    const byStatus = await eventsByStatus(deps);
    const cutShort = await truncationCount(deps, 7);
    const answers = cutShort > 0 ? await researchAnswerCount(deps, 7) : 0;
    const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
    return {
      eventsByStatus: byStatus,
      /** Dead letters still waiting for a replay (replayed ones are history and not counted). */
      deadLetterCount: await deps.stores.deadLetters.count({ pending: true }),
      backlog: byStatus.received + byStatus.processing + byStatus.failed,
      duplicateRate: rate(byStatus.skipped_duplicate, total),
      errorRate: rate(byStatus.failed + byStatus.dead_lettered, total),
      /** Flags a lead mirror that holds no converted leads (conversion numbers would read 0%). */
      leadMirrorConverted: await convertedMirrorCheck(deps),
      /** Leads whose research failed for lack of AI credit in the last 3 days and are still waiting for an automatic re-run (re-run leads are not counted). */
      creditFailedResearch: (await creditFailedLeadIds(deps)).length,
      /** Research answers the AI cut short (ran out of room) in the last 7 days. */
      researchCutShort: cutShort,
      /** AI research answers in the same 7 days (only counted when something was cut short). */
      researchAnswers: answers,
      /** Cut short often enough to need a look: over 1% of the week's answers (a few are normal and asked again). */
      researchCutShortHigh: cutShortTooMany(cutShort, answers),
    };
  });
}

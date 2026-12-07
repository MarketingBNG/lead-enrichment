/** Enrichment test container: makeTestDeps + fake enrichers wired into the dispatcher's deps. No network. */
import { makeTestDeps, type MakeTestDepsOptions } from "../helpers/deps.js";
import { createDispatcher } from "../../src/bus/dispatcher.js";
import { MemoryBus } from "../../src/bus/memory-bus.js";
import { registry } from "../../src/handlers/index.js";
import type { Deps } from "../../src/deps.js";
import type { Enricher, EnricherResult, EnrichmentProvider, Enrichers } from "../../src/ports/index.js";

export class FakeEnricher implements Enricher {
  calls: { requestId: string; leadId: string }[] = [];
  next: EnricherResult | Error = { status: "done", data: {} };
  constructor(public provider: EnrichmentProvider, public on = true, result?: EnricherResult) { if (result) this.next = result; }
  enabled() { return this.on; }
  async enrich(req: { requestId: string; lead: { id: string } }): Promise<EnricherResult> {
    this.calls.push({ requestId: req.requestId, leadId: req.lead.id });
    if (this.next instanceof Error) throw this.next;
    return this.next;
  }
}

export function setupEnrichment(opts: MakeTestDepsOptions & { enrichers?: Enrichers; extra?: Partial<Deps> } = {}) {
  const t = makeTestDeps(opts);
  const apollo = new FakeEnricher("apollo", true, { status: "done", data: { title: "CFO", industry: "Fintech", employeeCount: 120 } });
  const clay = new FakeEnricher("clay", true, { status: "pending" });
  const enrichers = opts.enrichers ?? { apollo, clay };
  const { bus: _b, ...noBus } = t.deps;
  // extra: optional ports the handlers should see (claySearch, pdl...).
  const base = { ...noBus, enrichers, ...(opts.extra ?? {}) };
  const dispatcher = createDispatcher(base, registry, { sleep: async () => {} });
  const bus = new MemoryBus(dispatcher, { log: t.log });
  dispatcher.setBus(bus);
  const deps: Deps = { ...base, bus };
  return { ...t, deps, dispatcher, bus, apollo, clay, drain: () => bus.drain() };
}

/** Methods that would write to Zoho: none may ever be called by enrichment. */
export const ZOHO_WRITE_METHODS = [
  "createLead", "updateLead", "updateOpportunity", "transitionStage", "convertLead", "createTask",
  "completeTask", "addNote", "logActivity", "sendEmail", "upsertConversation",
] as const;

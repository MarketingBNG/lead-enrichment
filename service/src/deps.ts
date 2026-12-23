/** Dependency container passed to every handler, job and route. */
import type { AppConfig, EnvConfig } from "./config/schema.js";
import type { ApolloPort, Clock, CrmPort, EventBus, IdGen, LlmPort, Logger, MeetingIntelPort, Notifier, Stores } from "./ports/index.js";

export interface Deps {
  env: EnvConfig;
  config: AppConfig;
  clock: Clock;
  ids: IdGen;
  log: Logger;
  crm: CrmPort;
  apollo: ApolloPort;
  fireflies: MeetingIntelPort;
  llm: LlmPort;
  /** Gemini, when GEMINI_API_KEY is set (fact check; see research/llm-choice.ts). */
  gemini?: LlmPort;
  notifier: Notifier;
  stores: Stores;
  bus: EventBus;
  /** Enrichment providers (Apollo People Match, Clay table). Optional: absent => none enabled. */
  enrichers?: import("./ports/index.js").Enrichers;
  /** People Data Labs (a second free title source for leads whose role is unknown). Absent => not used. */
  pdl?: import("./ports/index.js").PdlPort;
  /** Check-ins (Zoho People, read only). Absent => attendance is not connected; allocation works without it. */
  attendance?: import("./ports/index.js").AttendancePort;
  /** The OAuth client for "Connect Zoho People" (services/people-connect.ts). Absent => the connect button is not offered. */
  peopleConnect?: import("./services/people-connect.js").PeopleConnectConfig;
  /** Clay Public API search (CLAY_API_KEY); absent = Clay lookups off. */
  claySearch?: import("./ports/clay.js").ClaySearchPort;
  /** Connected mailboxes, read-only (email visibility in the lead tracker). Absent => no mailbox connected; nothing changes. */
  mailbox?: import("./ports/index.js").MailboxPort;
  /** Per-user Gmail consent settings (MAILBOX_PROVIDER=gmail_oauth). Absent => the connect routes answer not_enabled. */
  mailboxConnect?: import("./services/mailbox-connect.js").ConnectConfig;
  /** Plain HTTP for opening a lead's own website before research. Absent (tests) => sites are not opened. */
  webFetch?: typeof fetch;
  /** Anthropic Message Batches client (tests inject a fake; production builds one from ANTHROPIC_API_KEY). */
  batches?: import("./research/batch.js").BatchesClient;
  /** Tests: a batches client per API key (failover). */
  batchClientFactory?: (k: import("./adapters/llm/keys.js").LlmKeyDef) => import("./research/batch.js").BatchesClient;
  /** Tests: the Messages client that fills in a batch's incomplete answers (per API key). */
  fillInClientFactory?: (k: import("./adapters/llm/keys.js").LlmKeyDef) => import("./adapters/llm/fill-in.js").FillInClient;
}

/** Handler signature: one per §7 event (see handlers/). Must be idempotent. */
export type Handler = (deps: Deps, event: import("./schemas/events.js").EventEnvelope) => Promise<void>;

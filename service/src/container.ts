/**
 * Composition root. Picks real adapters when credentials exist, otherwise fakes (development/test
 * only, with a loud warning). Production refuses to start without the required credentials.
 */
import { pino } from "pino";
import type { Deps } from "./deps.js";
import { CRM_LABEL, type AppConfig, type CrmProvider, type EnvConfig } from "./config/schema.js";
import type { ApolloPort, CrmPort, LlmPort, Logger, MeetingIntelPort, Notifier, Stores } from "./ports/index.js";
import { systemClock } from "./util/clock.js";
import { randomIds } from "./util/ids.js";
import { createMemoryStores } from "./store/memory/index.js";
import { createDb, createPgStores } from "./store/postgres/index.js";
import { createZohoCrm } from "./adapters/zoho/index.js";
import { createApollo, createApolloEnricher } from "./adapters/apollo/index.js";
import { createPdl } from "./adapters/pdl/client.js";
import { connectedPeople, type PeopleConnectConfig } from "./services/people-connect.js";
import { createZohoPeople, peopleBaseFor } from "./adapters/zoho/people.js";
import { createClaySearch } from "./adapters/clay/search.js";
import { createClayEnricher } from "./adapters/clay/index.js";
import { createFireflies } from "./adapters/fireflies/index.js";
import { createGmailMailbox, parseServiceAccountKey } from "./adapters/gmail/index.js";
import type { MailboxPort } from "./ports/index.js";
import { connectedMailboxes, eligibleMailboxes, expectedMailboxes, oauthTokenSource, parseTokenKey, sameGoogleProject, type ConnectConfig } from "./services/mailbox-connect.js";
import { createAnthropicLlm, createFailoverLlm, KeyState, llmKeyDefs, makeSwitchAlert } from "./adapters/llm/index.js";
import { createGeminiLlm } from "./adapters/llm/gemini.js";
import { logNotifier } from "./adapters/notify/index.js";
import { inAppNotifier } from "./services/notifications.js";
import { channelNotifier } from "./services/alerts.js";
import { FakeApollo, FakeCrm, FakeFireflies, FakeLlm, seedDemo, seedDemoReviews, seedDemoTasks } from "./adapters/fakes/index.js";
import { OverlayCrm } from "./adapters/overlay/index.js";
import { withoutOwnPushes } from "./adapters/own-pushes.js";
import { watchStores } from "./services/crm-push.js";
import { withSpendLog } from "./services/ai-spend.js";
import { createDispatcher, type Dispatcher, type DispatcherOptions, type HandlerRegistry } from "./bus/dispatcher.js";
import { MemoryBus } from "./bus/memory-bus.js";
import { PgBossBus } from "./bus/pgboss-bus.js";
import { registry as defaultRegistry } from "./handlers/index.js";

export class MissingCredentialsError extends Error {
  constructor(public readonly missing: string[]) {
    super(`Missing required credentials in production: ${missing.join(", ")}`);
    this.name = "MissingCredentialsError";
  }
}

/** Production without ANTHROPIC_API_KEY: never fakes output, fails each AI call with a clear reason. */
const disabledLlm: LlmPort = {
  available: false,
  structured: async ({ task }) => { throw new Error(`AI is disabled (ANTHROPIC_API_KEY not set): cannot run "${task}"`); },
};

/** Placeholder bus until buildRuntime binds the real one; publishing through it is a bug. */
const unboundBus = { publish: async () => { throw new Error("bus not bound: use buildRuntime()"); } };

function has(...v: (string | undefined)[]): boolean {
  return v.every((x) => typeof x === "string" && x.trim().length > 0);
}

type CrmEnvKey = "ZOHO_CLIENT_ID" | "ZOHO_CLIENT_SECRET" | "ZOHO_REFRESH_TOKEN";
interface CrmAdapter {
  /** Settings that must be filled before this CRM can be reached (production refuses to start without them). */
  requiredEnv: readonly CrmEnvKey[];
  create(ctx: { env: EnvConfig; config: AppConfig; clock: Deps["clock"]; log: Logger; fetch: typeof fetch }): CrmPort;
}
/** The one place a CRM is chosen: CRM_PROVIDER picks an entry. Everything else talks to the CrmPort it returns. */
export const CRM_ADAPTERS: Record<CrmProvider, CrmAdapter> = {
  zoho: {
    requiredEnv: ["ZOHO_CLIENT_ID", "ZOHO_CLIENT_SECRET", "ZOHO_REFRESH_TOKEN"],
    create: ({ env, config, clock, log, fetch }) => createZohoCrm({ env, mapping: config.zoho, policy: config.policy, sla: config.sla, clock, log, fetch, readOnly: env.CRM_READ_ONLY }),
  },
};

/** Builds the dependency container. `bus` is a placeholder unless supplied in overrides. */
export async function buildDeps(env: EnvConfig, config: AppConfig, overrides: Partial<Deps> & { fetch?: typeof fetch } = {}): Promise<Deps> {
  const prod = env.NODE_ENV === "production";
  const log: Logger = overrides.log ?? pino({ level: env.NODE_ENV === "test" ? "silent" : "info" });
  const clock = overrides.clock ?? systemClock;
  const ids = overrides.ids ?? randomIds();
  const f = overrides.fetch ?? globalThis.fetch;

  const missing: string[] = [];
  const adapter = CRM_ADAPTERS[env.CRM_PROVIDER];
  const crmName = CRM_LABEL[env.CRM_PROVIDER];
  const crmOk = has(...adapter.requiredEnv.map((k) => env[k]));
  const llmOk = has(env.ANTHROPIC_API_KEY);
  if (prod && !overrides.crm && !crmOk) missing.push(...adapter.requiredEnv);
  if (prod && !overrides.stores && env.STORE !== "postgres") missing.push("STORE=postgres");
  if (prod && !overrides.stores && !has(env.DATABASE_URL)) missing.push("DATABASE_URL");
  if (missing.length) throw new MissingCredentialsError(missing);

  let crm: CrmPort;
  let demoSeeded = false;
  if (overrides.crm) crm = overrides.crm;
  else if (crmOk) crm = adapter.create({ env, config, clock, log, fetch: f });
  else {
    log.warn(`[sales-os] ${crmName} credentials missing: using FakeCrm with demo data. Nothing is written to the CRM.`);
    const fake = new FakeCrm({ policy: config.policy, clock, ids });
    if (env.NODE_ENV === "development") { seedDemo(fake, clock); seedDemoTasks(fake, clock); demoSeeded = true; }
    crm = fake;
  }

  let apollo: ApolloPort;
  if (overrides.apollo) apollo = overrides.apollo;
  else if (has(env.APOLLO_API_KEY)) apollo = createApollo({ apiKey: env.APOLLO_API_KEY!, baseUrl: env.APOLLO_BASE_URL, fetch: f, clock, query: {}, revealPersonalEmails: config.enrichment.apollo.revealPersonalEmails });
  else { log.warn("[sales-os] APOLLO_API_KEY missing: Apollo pulls are disabled (FakeApollo returns nothing)."); apollo = new FakeApollo(); }

  let fireflies: MeetingIntelPort;
  if (overrides.fireflies) fireflies = overrides.fireflies;
  else if (has(env.FIREFLIES_API_KEY)) fireflies = createFireflies({ apiKey: env.FIREFLIES_API_KEY!, apiUrl: env.FIREFLIES_API_URL, fetch: f });
  else { log.warn("[sales-os] FIREFLIES_API_KEY missing: using FakeFireflies (no call intelligence)."); fireflies = new FakeFireflies(); }

  let llm: LlmPort;
  let failover = false;
  const taskModels = {
    ...(has(env.RESEARCH_LLM_MODEL) ? { lead_research: env.RESEARCH_LLM_MODEL!, lead_factcheck: env.RESEARCH_LLM_MODEL!, site_image_text: env.RESEARCH_LLM_MODEL! } : {}),
    lead_factcheck_strong: has(env.VERIFY_LLM_MODEL) ? env.VERIFY_LLM_MODEL! : "claude-sonnet-5-5",
    ...(has(env.RESEARCH_LLM_MODEL) ? { lead_job_check: env.RESEARCH_LLM_MODEL! } : {}),
  };
  const keyDefs = llmKeyDefs(env);
  if (overrides.llm) llm = overrides.llm;
  else if (llmOk && keyDefs.length > 1) {
    // Several keys: use them in order; a credit/quota error on one moves to the next (see adapters/llm/failover.ts).
    failover = true;
    const adapters = Object.fromEntries(keyDefs.map((k) => [k.label, createAnthropicLlm({ apiKey: k.apiKey, ...(k.workspaceId ? { workspaceId: k.workspaceId } : {}), model: env.LLM_MODEL, log, taskModels })]));
    llm = createFailoverLlm({
      keys: keyDefs, adapters,
      state: new KeyState(() => stores.kv, clock, keyDefs.map((k) => k.label)),
      onSwitch: makeSwitchAlert({ crm: () => crm, notifier: () => notifier, stores: () => stores, log, env }),
    });
    log.info({ keys: keyDefs.map((k) => k.label) }, "[sales-os] LLM key failover enabled");
  }
  else if (llmOk) llm = createAnthropicLlm({
    apiKey: env.ANTHROPIC_API_KEY!, model: env.LLM_MODEL, log,
    ...(has(env.ANTHROPIC_WORKSPACE_ID) ? { workspaceId: env.ANTHROPIC_WORKSPACE_ID! } : {}),
    taskModels,
  });
  else if (prod) {
    // Optional in production: AI drafts, briefs and extraction are off; everything else runs.
    log.warn("[sales-os] ANTHROPIC_API_KEY missing: AI drafts, briefs and extraction are disabled.");
    llm = disabledLlm;
  } else { log.warn("[sales-os] ANTHROPIC_API_KEY missing: using FakeLlm canned drafts."); llm = new FakeLlm(); }

  // Every notification is stored for the bell in the console (services/notifications.ts), then goes to the chat webhook when set, else the log.
  const notifier: Notifier = overrides.notifier
    ?? inAppNotifier(() => ({ stores, clock, log }),
      channelNotifier(() => ({ stores, clock, log }), has(env.ALERT_WEBHOOK_URL) ? env.ALERT_WEBHOOK_URL!.trim() : undefined, logNotifier(log), f));

  let stores: Stores;
  if (overrides.stores) stores = overrides.stores;
  else if (env.STORE === "postgres") {
    if (!has(env.DATABASE_URL)) throw new Error("STORE=postgres requires DATABASE_URL");
    stores = createPgStores(createDb(env.DATABASE_URL!), clock, ids);
  } else {
    stores = createMemoryStores(clock, ids);
    // Dev only (never production): pending review items of every kind so each console pane has data.
    if (demoSeeded && !prod && env.NODE_ENV === "development") await seedDemoReviews(stores.reviews);
  }

  // CRM_READ_ONLY (default; ZOHO_READ_ONLY is the older name): the CRM is never written. Wrap it (the real CRM, or FakeCrm in
  // dev) in the local overlay, and treat every outreach channel as manual (email is copied and sent from the rep's mailbox).
  // An injected overrides.crm is used as given.
  if (!overrides.crm) crm = withoutOwnPushes(crm, () => stores.crmPush); // what we wrote there never reads back as contact with the lead
  if (env.CRM_READ_ONLY && !overrides.crm) {
    if (!stores.overlay) throw new Error("CRM_READ_ONLY requires a Stores implementation with an overlay store");
    crm = new OverlayCrm({ inner: crm, store: stores.overlay, clock, ids, policy: config.policy });
    config = readOnlyConfig(config);
    log.info(`[sales-os] ${crmName} is read-only: writes go to the local overlay; email is sent manually.`);
  }

  // Enrichment providers: disabled (enabled() === false) when their credentials are missing.
  const enrichers = overrides.enrichers ?? {
    apollo: createApolloEnricher({
      apiKey: env.APOLLO_API_KEY ?? "", baseUrl: env.APOLLO_BASE_URL, fetch: f,
      revealPersonalEmails: config.enrichment.apollo.revealPersonalEmails, revealPhone: config.enrichment.apollo.revealPhone,
    }),
    clay: createClayEnricher({
      fetch: f,
      ...(has(env.CLAY_TABLE_WEBHOOK_URL) ? { tableWebhookUrl: env.CLAY_TABLE_WEBHOOK_URL! } : {}),
      ...(has(env.CLAY_TABLE_WEBHOOK_TOKEN) ? { tableWebhookToken: env.CLAY_TABLE_WEBHOOK_TOKEN! } : {}),
    }),
  };
  if (!has(env.APOLLO_API_KEY)) log.warn("[sales-os] APOLLO_API_KEY missing: Apollo enrichment disabled.");
  if (!has(env.CLAY_TABLE_WEBHOOK_URL)) log.warn("[sales-os] CLAY_TABLE_WEBHOOK_URL missing: Clay enrichment disabled.");

  const pdl = overrides.pdl ?? (has(env.PDL_API_KEY) ? createPdl({ apiKey: env.PDL_API_KEY!, fetch: f }) : undefined);
  // Zoho People check-ins (read only): a server-based client with a Connect button, or a ready-made refresh token.
  const peopleId = env.ZOHO_PEOPLE_CLIENT_ID || env.ZOHO_CLIENT_ID, peopleSecret = env.ZOHO_PEOPLE_CLIENT_SECRET || env.ZOHO_CLIENT_SECRET;
  const peopleBase = env.ZOHO_PEOPLE_BASE_URL?.trim() || peopleBaseFor(env.ZOHO_ACCOUNTS_URL);
  let peopleConnect: PeopleConnectConfig | undefined = overrides.peopleConnect;
  if (!peopleConnect && has(env.ZOHO_PEOPLE_REDIRECT_URI)) {
    const uri = env.ZOHO_PEOPLE_REDIRECT_URI!.trim();
    if (!has(env.ZOHO_PEOPLE_CLIENT_ID, env.ZOHO_PEOPLE_CLIENT_SECRET)) log.warn("[sales-os] ZOHO_PEOPLE_REDIRECT_URI is set but ZOHO_PEOPLE_CLIENT_ID or ZOHO_PEOPLE_CLIENT_SECRET is missing: Zoho People cannot be connected.");
    else if (!/^https:\/\/[^/]+\/zoho-people\/callback$/.test(uri)) log.warn("[sales-os] ZOHO_PEOPLE_REDIRECT_URI must be https://<console host>/zoho-people/callback: Zoho People cannot be connected.");
    else peopleConnect = { clientId: env.ZOHO_PEOPLE_CLIENT_ID!.trim(), clientSecret: env.ZOHO_PEOPLE_CLIENT_SECRET!.trim(), redirectUri: uri, accountsUrl: env.ZOHO_ACCOUNTS_URL, baseUrl: peopleBase, fetch: f, clock };
  }
  const attendance = overrides.attendance ?? (has(env.ZOHO_PEOPLE_REFRESH_TOKEN) && has(peopleId, peopleSecret)
    ? createZohoPeople({ baseUrl: peopleBase, accountsUrl: env.ZOHO_ACCOUNTS_URL, clientId: peopleId!, clientSecret: peopleSecret!, refreshToken: env.ZOHO_PEOPLE_REFRESH_TOKEN!, fetch: f, clock })
    : peopleConnect ? connectedPeople(() => stores.kv, peopleConnect) : undefined);
  const claySearch = overrides.claySearch ?? (has(env.CLAY_API_KEY) ? createClaySearch({ apiKey: env.CLAY_API_KEY!, fetch: f }) : undefined);
  // Mailbox (read-only): only when explicitly switched on and fully configured. Off => the mailboxSync job does not run.
  let mailbox: MailboxPort | undefined = overrides.mailbox;
  if (!mailbox && env.MAILBOX_PROVIDER === "gmail") {
    const boxes = (env.GMAIL_MAILBOXES ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    if (!has(env.GMAIL_SERVICE_ACCOUNT_JSON) || !boxes.length) log.warn("[sales-os] MAILBOX_PROVIDER=gmail but GMAIL_SERVICE_ACCOUNT_JSON or GMAIL_MAILBOXES is missing: no mailbox is read.");
    else mailbox = createGmailMailbox({ key: parseServiceAccountKey(env.GMAIL_SERVICE_ACCOUNT_JSON!), mailboxes: boxes, fetch: f, kv: stores.kv });
  }
  // Per-user consent: each salesperson connects their own mailbox; only connected mailboxes are read.
  let mailboxConnect: ConnectConfig | undefined = overrides.mailboxConnect;
  if (!mailbox && !mailboxConnect && env.MAILBOX_PROVIDER === "gmail_oauth") {
    const domains = (env.MAILBOX_ALLOWED_DOMAINS ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (has(env.GMAIL_OAUTH_REDIRECT_URI) && !/\/mailbox\/callback$/.test(env.GMAIL_OAUTH_REDIRECT_URI!))
      log.warn("[sales-os] GMAIL_OAUTH_REDIRECT_URI should be https://<console host>/mailbox/callback (the console's server-side callback).");
    const redirectOk = /^https:\/\//.test(env.GMAIL_OAUTH_REDIRECT_URI ?? "") || (env.NODE_ENV !== "production" && /^http:\/\/localhost[:/]/.test(env.GMAIL_OAUTH_REDIRECT_URI ?? ""));
    if (has(env.GMAIL_OAUTH_REDIRECT_URI) && !redirectOk)
      log.warn("[sales-os] GMAIL_OAUTH_REDIRECT_URI must be an https address (http://localhost only outside production): mailbox connection stays off.");
    else if (!has(env.GMAIL_OAUTH_CLIENT_ID, env.GMAIL_OAUTH_CLIENT_SECRET, env.GMAIL_OAUTH_REDIRECT_URI, env.MAILBOX_TOKEN_KEY) || !domains.length)
      log.warn("[sales-os] MAILBOX_PROVIDER=gmail_oauth but the OAuth client, redirect, MAILBOX_TOKEN_KEY or MAILBOX_ALLOWED_DOMAINS is missing: no mailbox is read.");
    else mailboxConnect = { client: { clientId: env.GMAIL_OAUTH_CLIENT_ID!, clientSecret: env.GMAIL_OAUTH_CLIENT_SECRET!, redirectUri: env.GMAIL_OAUTH_REDIRECT_URI! },
      tokenKey: parseTokenKey(env.MAILBOX_TOKEN_KEY!), domains, fetch: f, revokeOnDisconnect: env.MAILBOX_REVOKE_ON_DISCONNECT };
    if (mailboxConnect && sameGoogleProject(env.GMAIL_OAUTH_CLIENT_ID, env.AUTH_GOOGLE_ID))
      log.warn("[sales-os] The Gmail mailbox client shares a Google Cloud project with the console sign-in client: a mailbox revoke also removes that person's sign-in grant. Use a dedicated project.");
  }
  if (!mailbox && mailboxConnect) {
    const mc = mailboxConnect;
    mailbox = createGmailMailbox({ accessToken: oauthTokenSource({ stores, clock, log }, mc), mailboxes: async () => connectedMailboxes(stores.kv, await eligibleMailboxes({ crm, stores }, mc.domains).catch(() => [])),
      expected: () => expectedMailboxes({ crm, stores }, mc.domains), fetch: f, kv: stores.kv });
  }
  const built: Deps = {
    env, config, clock, ids, log, crm, apollo, fireflies, notifier, stores, enrichers, webFetch: f, ...(mailbox ? { mailbox } : {}), ...(mailboxConnect ? { mailboxConnect } : {}), ...(pdl ? { pdl } : {}), ...(claySearch ? { claySearch } : {}), ...(attendance ? { attendance } : {}), ...(peopleConnect ? { peopleConnect } : {}),
    // Every AI call's usage goes to the spend log (an injected test LLM is used as given).
    llm: overrides.llm ? llm : withSpendLog(llm, { stores, clock, log }),
    ...(has(env.GEMINI_API_KEY) ? { gemini: withSpendLog(createGeminiLlm({ apiKey: env.GEMINI_API_KEY!, model: env.GEMINI_MODEL, fetch: f, log }), { stores, clock, log }) } : {}),
    bus: overrides.bus ?? unboundBus,
  };
  if (!overrides.stores) watchStores(stores, () => built); // every save of lead data is sent to the CRM's Sales OS fields (off until switched on)
  return built;
}

/** Copy of config for read-only mode: no system-connected channel; email becomes a manual channel. Never mutates the input. */
export function readOnlyConfig(config: AppConfig): AppConfig {
  const manual = config.policy.manualChannels.includes("email") ? config.policy.manualChannels : ["email" as const, ...config.policy.manualChannels];
  return { ...config, policy: { ...config.policy, connectedChannels: [], manualChannels: manual } };
}

export interface Runtime {
  deps: Deps;
  dispatcher: Dispatcher;
  bus: MemoryBus | PgBossBus;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface RuntimeOptions {
  overrides?: Partial<Deps> & { fetch?: typeof fetch };
  registry?: HandlerRegistry;
  dispatcher?: DispatcherOptions;
  /** MemoryBus only: process published events in the background. Default true outside test. */
  autoDrain?: boolean;
}

export async function buildRuntime(env: EnvConfig, config: AppConfig, opts: RuntimeOptions = {}): Promise<Runtime> {
  const { bus: _ignored, ...overrides } = opts.overrides ?? {};
  const base = await buildDeps(env, config, overrides);
  const { bus: _placeholder, ...noBus } = base;
  const dispatcher = createDispatcher(noBus, opts.registry ?? defaultRegistry, opts.dispatcher);
  const bus = env.STORE === "postgres" && !overrides.stores
    ? new PgBossBus({ connectionString: env.DATABASE_URL!, dispatcher, log: base.log })
    : new MemoryBus(dispatcher, { autoDrain: opts.autoDrain ?? env.NODE_ENV !== "test", log: base.log });
  dispatcher.setBus(bus);
  const deps: Deps = { ...base, bus };
  return {
    deps, dispatcher, bus,
    start: async () => { if (bus instanceof PgBossBus) await bus.start(); },
    stop: async () => { if (bus instanceof PgBossBus) await bus.stop(); },
  };
}

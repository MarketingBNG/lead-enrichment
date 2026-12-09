/** Shared test container: real config, memory stores, fakes, MemoryBus, fixed clock. No network. */
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { loadAppConfig } from "../../src/config/load.js";
import { EnvConfig, type AppConfig } from "../../src/config/schema.js";
import type { Deps } from "../../src/deps.js";
import type { Logger } from "../../src/ports/index.js";
import { fixedClock, type FixedClock } from "../../src/util/clock.js";
import { sequentialIds } from "../../src/util/ids.js";
import { createMemoryStores } from "../../src/store/memory/index.js";
import { FakeApollo, FakeCrm, FakeFireflies, FakeLlm, FakeNotifier } from "../../src/adapters/fakes/index.js";
import { createDispatcher, type Dispatcher, type DispatcherOptions, type HandlerRegistry, type ProcessOutcome } from "../../src/bus/dispatcher.js";
import { MemoryBus } from "../../src/bus/memory-bus.js";
import { registry as realRegistry } from "../../src/handlers/index.js";

const here = dirname(fileURLToPath(import.meta.url));
export const CONFIG_DIR = resolve(here, "../../../config");

type DeepPartial<T> = { [K in keyof T]?: T[K] extends (infer U)[] ? U[] : T[K] extends object ? DeepPartial<T[K]> : T[K] };

function merge<T>(base: T, over: DeepPartial<T> | undefined): T {
  if (!over) return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = v && typeof v === "object" && !Array.isArray(v) && b && typeof b === "object" && !Array.isArray(b) ? merge(b, v as never) : v;
  }
  return out as T;
}

export interface TestLogger extends Logger { lines: { level: string; obj: unknown; msg?: string }[] }
export function testLogger(): TestLogger {
  const lines: TestLogger["lines"] = [];
  const at = (level: string) => (obj: object | string, msg?: string) => { lines.push({ level, obj, msg }); };
  return { lines, info: at("info"), warn: at("warn"), error: at("error") };
}

export interface MakeTestDepsOptions {
  config?: DeepPartial<AppConfig>;
  env?: Record<string, string>;
  now?: string;
  registry?: HandlerRegistry;
  dispatcher?: DispatcherOptions;
  /** Seed rep_1, rep_2, mgr_1, ops_1 (default true). */
  seedUsers?: boolean;
}

export interface TestDeps {
  deps: Deps;
  config: AppConfig;
  crm: FakeCrm;
  llm: FakeLlm;
  fireflies: FakeFireflies;
  apollo: FakeApollo;
  notifier: FakeNotifier;
  bus: MemoryBus;
  dispatcher: Dispatcher;
  clock: FixedClock;
  log: TestLogger;
  drain(): Promise<ProcessOutcome[]>;
}

export function makeTestDeps(opts: MakeTestDepsOptions = {}): TestDeps {
  const base = loadAppConfig(CONFIG_DIR);
  // Legacy enrichment behaviour by default (every provider at once, no research gate); gate tests opt in via opts.config.
  const legacy = { routing: { defaultPoolUserIds: ["rep_1", "rep_2"] }, enrichment: { gate: { enabled: false }, providerStrategy: "all" as const } };
  const config = merge(merge(base, legacy), opts.config);
  const env = EnvConfig.parse({
    NODE_ENV: "test", STORE: "memory", WORKFLOW_VERSION: "test-1", ADMIN_ONLY_ACCESS: "false",
    ...(opts.env?.NODE_ENV === "production" ? { SESSION_SECRET: "test-production-session-secret" } : { ENABLE_DEV_LOGIN: "true" }),
    ...opts.env,
  });
  const clock = fixedClock(opts.now ?? "2026-03-02T05:30:00.000Z"); // Monday 11:00 Asia/Kolkata
  const ids = sequentialIds();
  const log = testLogger();
  const crm = new FakeCrm({ policy: config.policy, clock, ids });
  if (opts.seedUsers !== false) {
    crm.addUser({ id: "rep_1", name: "Riya Rep", email: "rep1@example.com", role: "salesperson", segments: ["smb"] });
    crm.addUser({ id: "rep_2", name: "Sam Rep", email: "rep2@example.com", role: "salesperson", segments: ["mid_market"] });
    crm.addUser({ id: "mgr_1", name: "Maya Manager", email: "mgr1@example.com", role: "manager" });
    crm.addUser({ id: "ops_1", name: "Omar Ops", email: "ops1@example.com", role: "ops_admin" });
  }
  const llm = new FakeLlm();
  const fireflies = new FakeFireflies();
  const apollo = new FakeApollo();
  const notifier = new FakeNotifier();
  const stores = createMemoryStores(clock, ids);
  const noBus = { env, config, clock, ids, log, crm, apollo, fireflies, llm, notifier, stores };
  const dispatcher = createDispatcher(noBus, opts.registry ?? realRegistry, { sleep: async () => {}, ...opts.dispatcher });
  const bus = new MemoryBus(dispatcher, { log });
  dispatcher.setBus(bus);
  const deps: Deps = { ...noBus, bus };
  return { deps, config, crm, llm, fireflies, apollo, notifier, bus, dispatcher, clock, log, drain: () => bus.drain() };
}

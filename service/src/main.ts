/** Process entry point: env -> config -> runtime -> scheduler -> HTTP server. */
import { loadAppConfig, loadEnv } from "./config/load.js";
import { buildRuntime } from "./container.js";
import { buildServer } from "./http/server.js";
import { failStuckResearch } from "./jobs/enrichment.js";
import { INTERRUPTED_ERROR } from "./research/orchestrator.js";
import { startScheduler } from "./jobs/scheduler.js";

async function main(): Promise<void> {
  const env = loadEnv();
  const config = loadAppConfig(env.CONFIG_DIR, env.CRM_PROVIDER);
  const runtime = await buildRuntime(env, config);
  await runtime.start();

  const scheduler = startScheduler(runtime.deps, runtime.bus);
  // Start the lead mirror (first full load / catch-up) now instead of waiting for the first 5-minute tick.
  void scheduler.runNow("leadMirrorSync");
  // Research runs inside this process: any still "requested" from before this start was cut off by the restart
  // (a deploy). Mark it failed now, not an hour later; new/backfill leads are re-queued at once (on-demand ones need a person).
  const bootIso = runtime.deps.clock.now().toISOString();
  // Rows sent to the AI, or queued, in the last 10 minutes are left alone: during a deploy the old container is still working
  // through its queue (failing them here dropped the paid result and bought a second run, or failed 23 queued re-researches
  // on 4 Dec 2026). A truly cut-off one is caught by the hourly sweep and re-queued.
  void failStuckResearch(runtime.deps, { before: bootIso, why: INTERRUPTED_ERROR, skipDispatchedAfter: new Date(Date.parse(bootIso) - 600_000).toISOString() })
    .catch((e: unknown) => runtime.deps.log.warn({ err: e instanceof Error ? e.message : String(e) }, "interrupted research sweep failed"));
  // Events whose processing was interrupted (crash/deploy/store outage) -> dead letters, so ops can replay them.
  const sweeper = setInterval(() => {
    runtime.dispatcher.sweepStuck()
      .then((r) => { if (r.deadLettered.length) runtime.deps.log.warn({ count: r.deadLettered.length }, "stuck events dead-lettered"); })
      .catch((e: unknown) => runtime.deps.log.error({ err: e instanceof Error ? e.message : String(e) }, "stuck-event sweep failed"));
  }, 15 * 60_000);
  sweeper.unref();

  const app = buildServer(runtime.deps, { dispatcher: runtime.dispatcher });
  await app.listen({ port: env.PORT, host: "0.0.0.0" });
  runtime.deps.log.info({ port: env.PORT, env: env.NODE_ENV, store: env.STORE }, "sales-os listening");

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    runtime.deps.log.info({ signal }, "shutting down");
    const timer = setTimeout(() => process.exit(1), 180_000) // research with web search can run 1-3 minutes;
    timer.unref();
    try {
      scheduler.stop();
      clearInterval(sweeper);
      await app.close();
      await runtime.stop();
      process.exit(0);
    } catch (e) {
      runtime.deps.log.error({ err: e instanceof Error ? e.message : String(e) }, "shutdown failed");
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e: unknown) => {
  console.error("[sales-os] fatal:", e instanceof Error ? e.message : e);
  process.exit(1);
});

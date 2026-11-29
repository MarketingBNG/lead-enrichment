/** GET /healthz and GET /metrics (Prometheus text exposition format 0.0.4). */
import type { FastifyInstance } from "fastify";
import type { Deps } from "../deps.js";
import { ReviewKind } from "../schemas/review.js";
import { eventsByStatus } from "./routes/ops.js";
import { requireAuth, requireRole } from "./auth.js";
import { timingSafeEqual } from "node:crypto";

function esc(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

export async function renderMetrics(deps: Deps, startedAt: Date): Promise<string> {
  const lines: string[] = [];
  const metric = (name: string, help: string, type: "gauge" | "counter", samples: [Record<string, string>, number][]) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, value] of samples) {
      const l = Object.entries(labels).map(([k, v]) => `${k}="${esc(v)}"`).join(",");
      lines.push(`${name}${l ? `{${l}}` : ""} ${value}`);
    }
  };

  const byStatus = await eventsByStatus(deps);
  metric("events_by_status", "Events in the operational store by status.", "gauge",
    Object.entries(byStatus).map(([status, n]) => [{ status }, n]));
  metric("dead_letters_total", "Dead-lettered events.", "gauge", [[{}, await deps.stores.deadLetters.count({ pending: true })]]);
  // One grouped count instead of listing up to 100k full review rows per kind.
  const counts = await deps.stores.reviews.countByKind({ status: "pending" });
  const pending: [Record<string, string>, number][] = ReviewKind.options.map((kind) => [{ kind }, counts[kind] ?? 0]);
  metric("reviews_pending_by_kind", "Pending review items by kind.", "gauge", pending);
  const uptime = Math.max(0, (deps.clock.now().getTime() - startedAt.getTime()) / 1000);
  metric("process_uptime_seconds", "Seconds since the HTTP server was built.", "gauge", [[{}, uptime]]);
  return lines.join("\n") + "\n";
}

export function registerHealthAndMetrics(app: FastifyInstance, deps: Deps, startedAt: Date): void {
  app.get("/healthz", async (_req, reply) => {
    // A dead database must fail the check so the platform restarts the container.
    try {
      await deps.stores.kv.get("healthz:probe");
      return { ok: true };
    } catch (e) {
      deps.log.error({ err: e instanceof Error ? e.message : String(e) }, "healthz: store unreachable");
      return reply.code(503).send({ ok: false });
    }
  });
  // /metrics is not public: METRICS_TOKEN set -> that bearer token is required (401 otherwise, for scrapers).
  // No token -> loopback callers (local/dev, internal scraper) or a signed-in ops_admin only.
  const auth = requireAuth(deps);
  const adminOnly = requireRole("ops_admin");
  app.get("/metrics", {
    preHandler: async function (this: unknown, req, reply) {
      const token = (deps.env as { METRICS_TOKEN?: string }).METRICS_TOKEN ?? process.env.METRICS_TOKEN;
      if (token) {
        const given = Buffer.from(req.headers.authorization ?? "", "utf8");
        const want = Buffer.from(`Bearer ${token}`, "utf8");
        if (given.length !== want.length || !timingSafeEqual(given, want)) return reply.code(401).send({ error: "unauthorized" });
        return;
      }
      if (["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.ip) && !req.headers["x-forwarded-for"]) return;
      const r = await (auth as unknown as (q: unknown, p: unknown) => Promise<unknown>).call(this, req, reply);
      if (reply.sent) return r;
      return (adminOnly as unknown as (q: unknown, p: unknown) => Promise<unknown>).call(this, req, reply);
    },
  }, async (_req, reply) => {
    reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
    return renderMetrics(deps, startedAt);
  });
}

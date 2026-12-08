/**
 * Gate-rule preview (8 Dec 2026): what would change if some gate switches were turned on. Decides every researched lead
 * (latest research, not decided by a person) from its stored research with today's settings and with the asked changes,
 * all together and one switch at a time. Free: no AI call, no web search, no lead is changed. Runs in the background
 * (thousands of leads take longer than a web request may), 200 leads at a time, and keeps its last result in kv.
 *
 * Why: a rule change is measured on all leads, held and passed, before it goes live (see docs/research-misses-and-fixes.md).
 */
import type { Deps } from "../deps.js";
import type { AppConfig } from "../config/schema.js";
import { decideGate, triage, waiveOffService, type GateResult } from "../core/gate.js";
import { leadsByIds } from "./revenue-preview.js";

/** Gate settings a preview may change: on/off switches and numbers only. */
export type GateOverrides = Partial<Record<keyof AppConfig["enrichment"]["gate"], boolean | number>>;
const KEY = "research:gate-preview:last";
const TIER: Record<string, string> = { P1: "A", P2: "B", P3: "C" };

export interface GatePreviewChange {
  leadId: string; company: string | null; title: string | null;
  from: { outcome: string; tier: string; reasons: string[] };
  to: { outcome: string; tier: string; reasons: string[]; dmBasis: string; tierReason: string | null };
  /** The lead's outcome as stored now (it can differ from today's rules when the re-check has not run since a rule change). */
  stored: string;
}
export interface GatePreview {
  status: "running" | "done" | "failed";
  startedAt: string; finishedAt?: string; error?: string;
  overrides: GateOverrides;
  checked: number;
  /** Today's rules give a different outcome than the stored one (re-check pending): counted, not part of the changes. */
  storedDiffers: number;
  outcomeChanges: Record<string, number>;
  tierChanges: Record<string, number>;
  /** Each switch alone: its outcome changes, tier changes and added reasons (e.g. {"otherDmRelease": {"hold→pass": 120, "tier B→A": 3, "+big_company_employee": 9}}). */
  bySwitch: Record<string, Record<string, number>>;
  /** New hold reasons the changes add, and how many leads get each. */
  newReasons: Record<string, number>;
  changes: GatePreviewChange[];
}

let running: Promise<void> | null = null;
/** A "running" result older than this is from a process that stopped mid-run (a deploy): a new preview may start. */
const STALE_MS = 30 * 60_000;
const CHUNK = 200;

export async function readGatePreview(deps: Deps): Promise<GatePreview | null> {
  const raw = await deps.stores.kv.get(KEY);
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as GatePreview;
    if (r.status === "running" && !running && deps.clock.now().getTime() - Date.parse(r.startedAt) > STALE_MS) return { ...r, status: "failed", error: "stopped (the app restarted during the run): start it again" };
    return r;
  } catch { return null; }
}

/** Starts a preview unless one is running in this process; returns at once. */
export async function startGatePreview(deps: Deps, overrides: GateOverrides): Promise<{ started: boolean }> {
  if (running) return { started: false };
  const startedAt = deps.clock.now().toISOString();
  // Claimed synchronously: a second request in the same moment sees it running.
  let release!: () => void;
  running = new Promise<void>((res) => { release = res; });
  void (async () => {
    try {
      await deps.stores.kv.set(KEY, JSON.stringify({ status: "running", startedAt, overrides, checked: 0 }));
      const r = await runGatePreview(deps, overrides, startedAt);
      await deps.stores.kv.set(KEY, JSON.stringify(r));
    } catch (err) {
      deps.log.warn({ err: String(err) }, "gate preview failed");
      await deps.stores.kv.set(KEY, JSON.stringify({ status: "failed", startedAt, overrides, checked: 0, error: String(err).slice(0, 300) })).catch(() => undefined);
    } finally {
      running = null;
      release();
    }
  })();
  return { started: true };
}

const withGate = (cfg: AppConfig, over: GateOverrides): AppConfig =>
  ({ ...cfg, enrichment: { ...cfg.enrichment, gate: { ...cfg.enrichment.gate, ...over } } }) as AppConfig;
const add = (m: Record<string, number>, k: string) => { m[k] = (m[k] ?? 0) + 1; };
const tierOf = (g: GateResult) => (g.priority ? TIER[g.priority] ?? g.priority : "none");

/**
 * Every lead whose newest finished research has a gate (passed or held), 200 at a time so only one chunk's research data is
 * in memory. A lead whose newest research is still running or failed, or that a person decided, is left out (as in the re-check).
 */
export async function runGatePreview(deps: Deps, overrides: GateOverrides, startedAt: string): Promise<GatePreview> {
  const out: GatePreview = { status: "done", startedAt, overrides, checked: 0, storedDiffers: 0, outcomeChanges: {}, tierChanges: {}, bySwitch: {}, newReasons: {}, changes: [] };
  const ids = [...new Set([...await deps.stores.research.leadIdsByGate({ gate: "pass" }), ...await deps.stores.research.leadIdsByGate({ gate: "hold" })])];
  const base = deps.config;
  const all = withGate(base, overrides);
  // Each switch that differs from today's setting, alone.
  const singles = Object.entries(overrides)
    .filter(([k, v]) => (base.enrichment.gate as Record<string, unknown>)[k] !== v)
    .map(([k, v]) => [k, withGate(base, { [k]: v } as GateOverrides)] as const);
  const now = deps.clock.now();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const [hist, leads] = await Promise.all([deps.stores.research.forLeads(chunk), leadsByIds(deps, chunk)]);
    for (const id of chunk) {
      const rec = hist[id]?.[0];
      const lead = leads.get(id);
      if (!rec || rec.status !== "done" || !rec.gate || !rec.data || rec.gate.review || !lead) continue;
      out.checked++;
      const t0 = triage(lead, base);
      const tier0 = rec.gate.outcome === "pass" ? waiveOffService(t0) : t0;
      const a = decideGate({ lead, tier0, research: rec.data, cfg: base, now });
      const b = decideGate({ lead, tier0, research: rec.data, cfg: all, now });
      if (a.outcome !== rec.gate.outcome) out.storedDiffers++;
      for (const [k, cfg] of singles) {
        const s = decideGate({ lead, tier0, research: rec.data, cfg, now });
        const keys = [...(s.outcome !== a.outcome ? [`${a.outcome}→${s.outcome}`] : []), ...(tierOf(s) !== tierOf(a) ? [`tier ${tierOf(a)}→${tierOf(s)}`] : []),
          ...s.reasons.filter((r) => !a.reasons.includes(r)).map((r) => `+${r}`)];
        for (const key of keys) add((out.bySwitch[k] ??= {}), key);
      }
      const outcomeMoved = a.outcome !== b.outcome, tierMoved = tierOf(a) !== tierOf(b);
      const reasonsMoved = [...a.reasons].sort().join() !== [...b.reasons].sort().join();
      if (outcomeMoved) add(out.outcomeChanges, `${a.outcome}→${b.outcome}`);
      if (tierMoved) add(out.tierChanges, `${tierOf(a)}→${tierOf(b)}`);
      for (const r of b.reasons) if (!a.reasons.includes(r)) add(out.newReasons, r);
      if ((outcomeMoved || tierMoved || reasonsMoved) && out.changes.length < 1500) out.changes.push({
        leadId: id, company: lead.company ?? null, title: lead.title ?? null,
        from: { outcome: a.outcome, tier: tierOf(a), reasons: a.reasons },
        to: { outcome: b.outcome, tier: tierOf(b), reasons: b.reasons, dmBasis: b.dmBasis, tierReason: b.tierReason ?? null },
        stored: rec.gate.outcome,
      });
    }
  }
  out.finishedAt = deps.clock.now().toISOString();
  return out;
}

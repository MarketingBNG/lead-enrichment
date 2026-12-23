/**
 * Attendance for lead allocation: reads check-ins (Zoho People, read only) on its own job and keeps the last answers in kv, so the
 * allocation sweep never waits for Zoho People. Off until a manager picks trial or on (AllocConfig.attendance).
 * trial = allocation works as before and what attendance would have done is written down; on = it decides.
 */
import type { Deps } from "../deps.js";
import { awayReps, CALL_IS_WORK_MS, officeMinutes, UNSURE_MIN, phaseOf, presentReps, STALE_MS, type AttendanceMode, type AttendanceSnapshot, type Phase } from "../core/attendance.js";
import { istDayOf, type AllocConfig, type Assignment, type Tier } from "../core/allocation.js";
import { loadConfig } from "./allocation.js";
import { peopleConnection } from "./people-connect.js";

const SNAP_KEY = "attendance:snapshot", WAIT_KEY = "alloc:waiting", TRIAL_KEY = "attendance:trial";
const TRIAL_KEEP = 200;

const read = async <T>(deps: Deps, key: string, empty: T): Promise<T> => {
  const raw = await deps.stores.kv.get(key);
  if (!raw) return empty;
  try { return JSON.parse(raw) as T; } catch { return empty; }
};
export const loadSnapshot = (deps: Deps): Promise<AttendanceSnapshot | null> => read<AttendanceSnapshot | null>(deps, SNAP_KEY, null);

/** A Ready lead not given out yet because nobody who may take it is at work. Kept so a long closure never drops it. */
export interface Waiting { since: string; rowId: string; tier: Tier; leadName?: string; /** The India day the managers were last told. */ told?: string; why?: string }
export const loadWaiting = (deps: Deps): Promise<Record<string, Waiting>> => read<Record<string, Waiting>>(deps, WAIT_KEY, {});
export const saveWaiting = (deps: Deps, w: Record<string, Waiting>): Promise<void> => deps.stores.kv.set(WAIT_KEY, JSON.stringify(w));

export interface TrialRow { at: string; leadId: string; leadName?: string; actual: string | null; would: string | null; why?: string }
export const loadTrial = (deps: Deps): Promise<TrialRow[]> => read<TrialRow[]>(deps, TRIAL_KEY, []);
export const clearTrial = (deps: Deps): Promise<void> => deps.stores.kv.set(TRIAL_KEY, "[]");
export async function addTrial(deps: Deps, rows: TrialRow[]): Promise<void> {
  if (rows.length) await deps.stores.kv.set(TRIAL_KEY, JSON.stringify([...(await loadTrial(deps)), ...rows].slice(-TRIAL_KEEP)));
}

export interface AttendanceNow { mode: AttendanceMode; from: string; away: Set<string>; present: Set<string>; /** Last seen out, no fresh answer since: neither away nor back. */ unsure: Set<string>; phase: Phase; at: number }
/** Who is at work right now, for one allocation decision. null = attendance is off or not connected: allocation as before. */
export async function attendanceNow(deps: Deps, cfg: AllocConfig, all: Record<string, Assignment>): Promise<AttendanceNow | null> {
  if (!cfg.attendance || !deps.attendance) return null;
  const snap = await loadSnapshot(deps).catch(() => null);
  const now = deps.clock.now().getTime();
  const lastCall: Record<string, number> = {};
  for (const a of Object.values(all)) for (const c of a.calls ?? []) {
    const t = Date.parse(c.at);
    if (c.rep && c.source !== "zoho" && t <= now + 60_000 && t > (lastCall[c.rep] ?? 0)) lastCall[c.rep] = t;
  }
  const unsure = new Set(cfg.reps.filter((r) => {
    const p = r.email ? snap?.people[r.email.trim().toLowerCase()] : undefined, at = p ? Date.parse(p.at) : NaN;
    return !!p && !p.in && now - at > STALE_MS && officeMinutes(at, now, cfg.workHours) <= UNSURE_MIN && !(now - (lastCall[r.key] ?? 0) <= CALL_IS_WORK_MS);
  }).map((r) => r.key));
  return { unsure, mode: cfg.attendance.mode, from: cfg.attendance.from, away: awayReps(cfg.reps, snap, now, lastCall), present: presentReps(cfg.reps, snap, now), phase: phaseOf(now, cfg.workHours), at: now };
}

/** Every 2 minutes, 8:00 to 23:00 India time: read each person's day. A person whose read fails keeps the last answer until it is too old. */
export async function attendancePoll(deps: Deps, opts: { force?: boolean } = {}): Promise<{ read: number; failed: number } | null> {
  if (!deps.attendance) return null;
  const cfg = await loadConfig(deps);
  if (!cfg.attendance && !opts.force) return null;
  const now = deps.clock.now(), hour = (now.getTime() / 3_600_000 + 5.5) % 24;
  if (!opts.force && (hour < 8 || hour >= 23)) return null;
  const day = istDayOf(now);
  const emails = [...new Set(cfg.reps.map((r) => r.email?.trim().toLowerCase()).filter((e): e is string => !!e))];
  const people = { ...((await loadSnapshot(deps))?.people ?? {}) };
  let ok = 0, failed = 0, down = 0, first = "";
  for (let i = 0; i < emails.length; i += 4) {
    await Promise.all(emails.slice(i, i + 4).map(async (e) => {
      try { people[e] = { in: (await deps.attendance!.day(e, day)).in, at: deps.clock.now().toISOString() }; ok++; }
      catch (err) { const m = err instanceof Error ? err.message : String(err); failed++; first ||= m; if (!/zoho_people_(unreadable|http_40[04])/.test(m)) down++; } // an answer about one person says nothing about the next
    }));
    if (!ok && down >= 4) break; // refused or down: do not keep asking
  }
  for (const k of Object.keys(people)) if (!emails.includes(k)) delete people[k];
  await deps.stores.kv.set(SNAP_KEY, JSON.stringify({ people }));
  if (failed) deps.log.warn({ failed, ok, err: first }, "attendance: some people could not be read (treated as before attendance once their last answer is 10 minutes old)");
  return { read: ok, failed };
}

/** For the Allocation page: who is in, who waits, what the trial saw. */
export async function attendanceView(deps: Deps) {
  const cfg = await loadConfig(deps), now = deps.clock.now().getTime();
  const [snap, waiting, trial, connection] = await Promise.all([loadSnapshot(deps), loadWaiting(deps), loadTrial(deps), peopleConnection(deps)]);
  const connected = !!deps.attendance && (await deps.attendance.connected?.() ?? true);
  return {
    connected, canConnect: !!deps.peopleConnect, connection: connected ? connection : null, mode: cfg.attendance?.mode ?? "off", from: cfg.attendance?.from ?? null, by: cfg.attendance?.by ?? null,
    people: cfg.reps.map((r) => {
      const p = r.email ? snap?.people[r.email.trim().toLowerCase()] : undefined;
      return { key: r.key, name: r.name, state: !p || !(now - Date.parse(p.at) <= STALE_MS) ? "unknown" as const : p.in ? "in" as const : "out" as const, at: p?.at ?? null };
    }),
    waiting: Object.entries(waiting).map(([leadId, w]) => ({ leadId, ...w })).sort((a, b) => a.since.localeCompare(b.since)),
    trial: trial.filter((x) => !cfg.attendance || x.at >= cfg.attendance.from).slice(-50).reverse(),
  };
}

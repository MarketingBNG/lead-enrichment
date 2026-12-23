import { describe, expect, it } from "vitest";
import { allocationSweep, handOutQueue, handOverLead, loadAll, loadConfig, moveHeldLeads, overrideAssignment, resetRepDepartmentsCache, resetToCrmOwners, saveConfig, setAttendance, setDeptTimers, setOwnerSyncSkipDepts, setTimersPaused, setZohoOwnerSync, syncZohoOwner } from "../../src/services/allocation.js";
import { attendancePoll } from "../../src/services/attendance.js";
import { CALL_SUMMARY_VERSION, MIRROR_STATE_KEY } from "../../src/services/lead-mirror.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

/**
 * "CFO 2 and IPR leads should not be moved": the live rules, played with random days. Each round is a different random story of new leads,
 * tier changes, leads leaving and re-entering Ready, sweeps, check-ins, timers switched company-wide, the dialer handing leads over,
 * the queue handed out, owners reset, the owner button, statuses, unreadable departments and CRM failures.
 */
const ROUNDS = Number(process.env.PROTECTED_ROUNDS ?? 24);
const CFO3 = ["hem", "pra", "ravi", "madhu", "sad"], CFO2 = ["amit", "rik", "san", "deb", "nar"], KEYS = [...CFO3, ...CFO2, "vidhi"];
const PROTECTED = new Set([...CFO2, "vidhi"]);
/** Who may hold a lead of this CRM owner. */
const ALLOWED: Record<string, string[]> = { amit: ["rik", "san"], nar: ["amit"], deb: ["deb"], rik: ["rik"], san: ["san"], vidhi: ["vidhi"] };
const rng = (seed: number) => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };

async function round(seed: number): Promise<{ given: number; sweeps: number; cfo3Moves: number }> {
  const rnd = rng(seed), pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!, chance = (p: number) => rnd() < p;
  resetRepDepartmentsCache();
  const t = makeTestDeps({ now: "2026-11-23T04:30:00.000Z" }), d = t.deps, kv = d.stores.kv;
  const cfg = { ...previousAllocConfig(), enabled: true };
  const { dailyCap: _, ...base } = cfg.reps[0]!;
  cfg.reps = KEYS.map((key) => ({ ...base, key, name: key, email: `${key}@example.com`, status: key === "deb" || key === "nar" ? "leave" as const : "active" as const, limits: { A: 3, B: 5, C: 0 },
    ...(key === "hem" || key === "deb" || key === "nar" ? { dailyCap: 4.5 } : {}), ...(key === "deb" || key === "vidhi" ? { crmLeadsOnly: true } : {}) }));
  const m = { firstCallMin: 15, reassignMin: 60, fewestThisMonth: true };
  cfg.rows = [
    { ...m, id: "ab_meta", label: "Meta AB", tiers: ["A", "B"], types: ["direct"], reps: ["pra", "ravi", "deb", "nar", "hem", "madhu"], overflow: ["pra", "ravi"] },
    { ...m, id: "c_meta", label: "Meta C", tiers: ["C"], types: ["direct"], reps: ["pra", "ravi", "madhu", "deb", "nar", "hem"], overflow: ["pra", "ravi"] },
    { ...m, id: "ab_li", label: "LinkedIn AB", tiers: ["A", "B"], types: ["linkedin"], reps: ["amit", "sad"], noReassign: true, keepCrmOwner: true },
    { ...m, id: "c_li", label: "LinkedIn C", tiers: ["C"], types: ["linkedin"], reps: ["sad", "amit", "ravi"], noReassign: true, keepCrmOwner: true },
    { ...m, id: "web", label: "Web", tiers: ["A", "B", "C"], types: ["form", "canada", "us_tax", "meta", "google", "website", "other"], reps: ["sad"] },
  ];
  cfg.workHours = { days: [1, 2, 3, 4, 5, 6], startHour: 10.5, endHour: 19 };
  cfg.standIns = { amit: { to: ["rik", "san"], from: "2026-01-01" }, nar: { to: ["amit"], from: "2026-01-01" } };
  await saveConfig(d, cfg);
  for (const k of KEYS) t.crm.addUser({ id: `z_${k}`, name: k, email: `${k}@example.com`, role: "salesperson" });
  const DEPTS = JSON.stringify({ version: 1, departments: [{ id: "d3", name: "CFO 3", head: null, managers: [], members: CFO3.map((k) => `${k}@example.com`) }, { id: "d2", name: "CFO 2", head: "amit@example.com", managers: ["san@example.com"], members: ["rik", "deb", "nar"].map((k) => `${k}@example.com`) }] });
  await kv.set("org:departments", DEPTS);
  await setOwnerSyncSkipDepts(d, ["d2"]); await setTimersPaused(d, true, "M"); await setDeptTimers(d, "d3", true, "M"); await setZohoOwnerSync(d, true, "M");
  // Ready leads, the CRM copy and check-ins
  const ready: Record<string, { p: string; at: string; pass: boolean }> = {}, owner: Record<string, string> = {}, since: Record<string, string> = {}, byManager = new Set<string>();
  const rs = d.stores.research as unknown as { forLeads: unknown; leadIdsByGate: unknown };
  rs.leadIdsByGate = async () => Object.keys(ready).filter((i) => ready[i]!.pass);
  rs.forLeads = async (ids: string[]) => Object.fromEntries(ids.filter((i) => ready[i]).map((i) => [i, [{ status: "done", gate: { outcome: ready[i]!.pass ? "pass" : "hold", priority: ready[i]!.p, reasons: [] }, requestedAt: ready[i]!.at, completedAt: ready[i]!.at }]]));
  const created: Record<string, string> = {};
  const liveOwner = async (id: string) => (await t.crm.getLead(id))?.ownerId;
  (d.stores.leadMirror as unknown as { query: unknown }).query = async (q: { ids?: string[] }) => ({ items: await Promise.all((q.ids ?? []).filter((i) => created[i]).map(async (id) => ({ id, lastName: id, converted: false, createdAt: created[id], ownerId: await liveOwner(id) }))), nextCursor: null });
  await kv.set(MIRROR_STATE_KEY, JSON.stringify({ fullLoadCompletedAt: "2026-11-23T04:00:00.000Z", lastSyncAt: "2026-11-23T04:00:00.000Z", callSummaryVersion: CALL_SUMMARY_VERSION }));
  let inNow = new Set<string>(KEYS);
  d.attendance = { day: async (e) => ({ in: inNow.has(e.split("@")[0]!) }) };
  // Every owner written to the CRM is checked at the moment it is written, against the owner it replaces.
  const write = t.crm.writeLeadOwner.bind(t.crm), story: string[] = [];
  const fail = (why: string): never => { throw new Error(`round ${seed}: ${why}\n${story.slice(-12).join("\n")}`); };
  t.crm.writeLeadOwner = async (id: string, to: string) => {
    const was = (await liveOwner(id))?.slice(2);
    if (was && PROTECTED.has(was) && to !== `z_${was}`) fail(`CRM owner of ${id} changed from ${was} to ${to}`);
    if (was && PROTECTED.has(was)) fail(`CRM owner of ${id} rewritten needlessly`);
    await write(id, to);
    const l = (t.crm as unknown as { leads: Map<string, { ownerId?: string }> }).leads.get(id); if (l) l.ownerId = to;
  };
  const check = async () => {
    for (const a of Object.values(await loadAll(d))) {
      const o = owner[a.leadId]!;
      if (PROTECTED.has(o) && !byManager.has(a.leadId) && a.rep && !ALLOWED[o]!.includes(a.rep)) fail(`${o}'s lead ${a.leadId} is with ${a.rep}: ${JSON.stringify(a.log.slice(-4))}`);
      let holder: string | undefined;
      for (const e of a.log) {
        if (e.kind === "assigned" || e.kind === "reassigned" || e.kind === "override") holder = e.rep;
        if ((e.kind === "warn_rep" || e.kind === "warn_manager" || e.kind === "miss") && holder && PROTECTED.has(holder)) fail(`${a.leadId} had a ${e.kind} while with ${holder}`);
        if (e.kind === "reassigned" && /no call by|not at work/.test(e.reason ?? "") && e.at > since[a.leadId]! && PROTECTED.has(o) && !byManager.has(a.leadId)) fail(`${o}'s lead ${a.leadId} moved by a timer`);
      }
      if (a.missedBy.some((k) => PROTECTED.has(k))) fail(`${a.leadId} missedBy ${a.missedBy}`);
    }
  };
  let n = 0, sweeps = 0;
  const some = async (f: (a: Awaited<ReturnType<typeof loadAll>>[string]) => boolean) => { const xs = Object.values(await loadAll(d)).filter(f); return xs.length ? pick(xs) : null; };
  const quiet = async (what: string, f: () => Promise<unknown>) => { story.push(`${t.clock.now().toISOString()} ${what}`); try { await f(); } catch (e) { if (/^round /.test((e as Error).message)) throw e; story.push(`   refused: ${(e as Error).message}`); } };
  for (let step = 0; step < 170; step++) {
    const x = rnd();
    if (x < 0.26) { const id = `L${n++}`, o = pick([...KEYS, "amit", "nar", "deb", "vidhi"]); owner[id] = o; since[id] = created[id] = t.clock.now().toISOString(); t.crm.addLead({ id, firstName: id, lastName: "X", company: `Co ${id}`, leadSource: chance(0.3) ? "Incorporation LinkdIn" : "Calendly", ownerId: `z_${o}` }); ready[id] = { p: pick(["P1", "P2", "P3"]), at: created[id]!, pass: chance(0.9) }; story.push(`new ${id} of ${o}`); }
    else if (x < 0.36 && n) { const id = `L${Math.floor(rnd() * n)}`; ready[id]!.p = pick(["P1", "P2", "P3"]); story.push(`tier ${id} ${ready[id]!.p}`); }
    else if (x < 0.42 && n) { const id = `L${Math.floor(rnd() * n)}`; ready[id]!.pass = !ready[id]!.pass; ready[id]!.at = t.clock.now().toISOString(); story.push(`ready ${id} ${ready[id]!.pass}`); }
    else if (x < 0.50) { const a = await some((y) => !!y.rep && !y.closed); if (a) { const to = pick(KEYS); await quiet(`dialer: ${a.leadId} ${a.rep} -> ${to}`, async () => { await handOverLead(d, a.leadId, `${to}@example.com`, chance(0.8) ? a.rep : null, "Dialer", "Number owned by another dialer rep", true); if (PROTECTED.has(a.rep!) && to !== a.rep) fail(`the dialer took ${a.leadId} from ${a.rep}`); }); } }
    else if (x < 0.53) await quiet("hand out queue", () => handOutQueue(d, { apply: true, by: "Mgr" }));
    else if (x < 0.55) await quiet("reset to owners", () => resetToCrmOwners(d, { apply: true, by: "Mgr", queueOnly: chance(0.5) }));
    else if (x < 0.58) { const a = await some((y) => !!y.rep); if (a) await quiet(`owner button ${a.leadId}`, () => syncZohoOwner(d, a.leadId, "Mgr")); }
    else if (x < 0.60) { const a = await some((y) => !!y.rep && !y.closed); if (a) { byManager.add(a.leadId); await quiet(`manager moves ${a.leadId}`, () => overrideAssignment(d, a.leadId, pick(KEYS), "Mgr", "covering")); } }
    else if (x < 0.62) { const a = await some((y) => !!y.rep && !y.closed && !PROTECTED.has(y.rep)); if (a) { byManager.add(a.leadId); await quiet(`manager bulk ${a.leadId}`, () => moveHeldLeads(d, [{ from: a.rep!, to: [pick(CFO2)], leadIds: [a.leadId] }], { apply: true, by: "Mgr" })); } }
    else if (x < 0.65) { const c = await loadConfig(d), r = pick(c.reps); r.status = pick(["active", "active", "leave", "meeting"] as const); await saveConfig(d, c); story.push(`${r.key} ${r.status}`); }
    else if (x < 0.67) { const on = chance(0.3); await setTimersPaused(d, !on, "M", { newOnly: chance(0.5) }); if (!on) await setDeptTimers(d, pick(["d3", "d3", "d2"]), true, "M"); story.push(`timers company-wide ${on}`); }
    else if (x < 0.70) { await setAttendance(d, pick(["off", "trial", "on"] as const), "M"); story.push("attendance changed"); }
    else if (x < 0.74) inNow = new Set(KEYS.filter(() => chance(0.6)));
    else if (x < 0.76 && n) { const id = `L${Math.floor(rnd() * n)}`, o = pick([...PROTECTED]); // someone gives it to a protected person in the CRM
      const l = (t.crm as unknown as { leads: Map<string, { ownerId?: string }> }).leads.get(id); if (l) l.ownerId = `z_${o}`;
      const a = (await loadAll(d))[id]; owner[id] = o; since[id] = t.clock.now().toISOString(); if (a?.rep || a?.firstCallAt) byManager.add(id); story.push(`CRM owner ${id} -> ${o}`); }
    else {
      const broken = chance(0.06), down = chance(0.05), get = t.crm.getLead, list = t.crm.listUsers;
      if (broken) await kv.set("org:departments", "{broken");
      if (down) { t.crm.getLead = async () => { throw new Error("429"); }; t.crm.listUsers = async () => { throw new Error("429"); }; }
      t.clock.advance(pick([1, 5, 20, 65, 180, 700]) * 60_000);
      if (down) (d.stores.leadMirror as unknown as { ok?: boolean }).ok = false;
      await attendancePoll(d).catch(() => null); await quiet(`sweep${broken ? " (departments unreadable)" : ""}${down ? " (CRM down)" : ""}`, () => allocationSweep(d)); sweeps++;
      t.crm.getLead = get; t.crm.listUsers = list; if (broken) await kv.set("org:departments", DEPTS);
    }
    await check();
  }
  const all = Object.values(await loadAll(d));
  return { given: all.filter((a) => a.rep && PROTECTED.has(owner[a.leadId]!)).length, sweeps, cfo3Moves: all.reduce((k, a) => k + a.log.filter((e) => e.kind === "reassigned" && /no call by/.test(e.reason ?? "")).length, 0) };
}

describe("CFO 2 and IPR leads are never moved", () => {
  const total = { given: 0, sweeps: 0, cfo3Moves: 0 };
  for (let i = 1; i <= ROUNDS; i++) it(`round ${i}`, async () => { const r = await round((i + Number(process.env.PROTECTED_FROM ?? 0)) * 7919); total.given += r.given; total.sweeps += r.sweeps; total.cfo3Moves += r.cfo3Moves; });
  it("the rounds really tested something: many protected leads, and other people's leads did move", () => {
    expect(total.given).toBeGreaterThan(ROUNDS * 5); expect(total.cfo3Moves).toBeGreaterThan(ROUNDS);
    if (process.env.PROTECTED_ROUNDS) console.log("ROUNDS", ROUNDS, total);
  });
});

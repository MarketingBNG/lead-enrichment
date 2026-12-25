/**
 * Sends Sales OS's lead data to the CRM (its own Sales OS fields there): as soon as research on a lead is saved, and on every later change.
 *
 * Hard rule (the user, 24 Dec 2026): nothing that exists in the CRM is ever replaced. The adapter enforces it (CrmPort.pushLeadData):
 * only Sales OS's own fields, plus a few CRM fields that are empty at that moment. Those are filled only after the guard check
 * (checkGuard) proved on a test lead that the CRM really refuses a write when the lead changed meanwhile.
 *
 * How: a change marks the lead as waiting (crm_push.dirty_at, survives a restart), then it is sent a moment later. Every minute the job
 * sends what still waits, picks up allocation changes, and compares a slice of all leads so nothing stays missed.
 * A slow or failing CRM never delays or breaks research.
 *
 * One exception to "never replaced" (the user, 25 Dec 2026: "only fix the data we filled in zoho"): takeBack empties a field that still holds
 * exactly what we put there. Only an admin starts it, lead by lead and field by field; nothing here runs it by itself.
 *
 * Modes: off (default) / test (only the listed leads) / on (leads that came in since it was switched on, or were sent before; with
 * `load` every lead Sales OS has data on). The CRM's own rules do not run on these writes, unless `workflows` is on, and then only when a
 * new lead becomes ready.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Deps } from "../deps.js";
import type { CrmPushRow, EnrichmentRecord, LeadPushFill, LeadPushOptions, LeadPushOwn, ListedLead, ResearchRecord, Stores } from "../ports/index.js";
import { tierOfPriority, type GateResult } from "../core/gate.js";
import type { ResearchData } from "../schemas/research.js";
import type { Assignment, AllocConfig } from "../core/allocation.js";
import { effective, loadAll, loadConfig } from "./allocation.js";
import { findResearchedDuplicate } from "./duplicates.js";
import { mergeProfile } from "../enrichment/profile.js";
import { revealedContacts } from "../research/contacts.js";
import { findRelatedLeads } from "./related-leads.js";
import { localStatusOf } from "./lead-status.js";
import { isOwnWrite } from "../adapters/own-pushes.js";
import { lastLeft, refusedLately } from "../util/api-usage.js";
import { cleanTitle, fillProblems, matchedIn, MAX_REVENUE, MIN_REVENUE, type FillKey, type FillProblem } from "../core/crm-fill-rules.js";

const CFG = "crmpush:config", CURSOR = "crmpush:alloc-cursor", COMPARE = "crmpush:compare-at", LEASE = "crmpush:lease", ALERTED = "crmpush:alerted", TAKEN_BACK = "crmpush:taken-back";
const PER_RUN = 400, COMPARE_SLICE = 100, AT_ONCE = 3, RUN_MS = 45_000, SOON_MS = 500, PART = 12;
const SMALL = 2000, LARGE = 32_000, LINE = 255;

export interface CrmPushConfig {
  mode: "off" | "test" | "on"; testIds: string[]; load: boolean; workflows: boolean;
  /** Part of the load a person asked for even though the CRM's credits are low: leads that came in since then. Stops for 30 minutes when the CRM refuses a call. */
  loadSince?: string;
  /** When it was first switched on; kept, so a pause or a test never leaves a new lead out. */
  from?: string; by?: string;
  /** The guard check passed: empty CRM fields may be filled. */
  guardAt?: string;
  /** Stricter rules for what goes into empty CRM fields (core/crm-fill-rules.ts). Off unless an admin switches it on; a mode change keeps it. */
  strictFill?: boolean;
}
const OFF: CrmPushConfig = { mode: "off", testIds: [], load: false, workflows: false };
export async function loadPushConfig(deps: Pick<Deps, "stores">): Promise<CrmPushConfig> {
  const raw = await deps.stores.kv.get(CFG);
  if (!raw) return OFF;
  try { return { ...OFF, ...(JSON.parse(raw) as Partial<CrmPushConfig>) }; } catch { return OFF; } // unreadable = off, never "send"
}
export async function savePushConfig(deps: Pick<Deps, "stores" | "clock">, next: Omit<CrmPushConfig, "from" | "guardAt" | "strictFill">, by: string): Promise<CrmPushConfig> {
  const cur = await loadPushConfig(deps);
  const cfg: CrmPushConfig = { mode: next.mode, testIds: next.testIds, load: next.mode === "on" && next.load, workflows: next.mode === "on" && next.workflows, by, ...(next.mode === "on" && next.load && next.loadSince ? { loadSince: next.loadSince } : {}),
    ...(cur.from ? { from: cur.from } : next.mode === "on" ? { from: deps.clock.now().toISOString() } : {}), ...(cur.guardAt ? { guardAt: cur.guardAt } : {}), ...(cur.strictFill ? { strictFill: true } : {}) };
  await deps.stores.kv.set(CFG, JSON.stringify(cfg));
  if (cfg.loadSince && deps.stores.crmPush && deps.stores.leadMirror) {
    const known = new Set([...(await deps.stores.research.leadIdsByGate({ gate: "pass" })), ...(await deps.stores.research.leadIdsByGate({ gate: "hold" }))]);
    const ids: string[] = [];
    for (let cursor: string | null = "0"; cursor !== null;) { const r: { items: ListedLead[]; nextCursor: string | null } = await deps.stores.leadMirror.query({ createdAfter: cfg.loadSince, excludeConverted: true, order: "created_desc", limit: 2000, cursor }); ids.push(...r.items.map((l) => l.id).filter((id) => known.has(id))); cursor = r.nextCursor; }
    const done = new Set((await deps.stores.crmPush.get(ids)).filter((r) => r.pushedAt).map((r) => r.leadId));
    await deps.stores.crmPush.mark(ids.filter((id) => !done.has(id)), new Date(deps.clock.now().getTime() - 86_400_000).toISOString());
  }
  if (cfg.mode === "test" && deps.stores.crmPush) await deps.stores.crmPush.mark(cfg.testIds, deps.clock.now().toISOString());
  return cfg;
}

/** Switches the stricter fill rules on or off. Nothing else changes and no lead is sent because of it. */
export async function saveStrictFill(deps: Pick<Deps, "stores">, on: boolean, by: string): Promise<CrmPushConfig> {
  const { strictFill: _s, ...cur } = await loadPushConfig(deps);
  const cfg: CrmPushConfig = { ...cur, ...(on ? { strictFill: true } : {}), by };
  await deps.stores.kv.set(CFG, JSON.stringify(cfg));
  return cfg;
}

// ---------------------------------------------------------------- what is sent
const REASONS: Record<string, string> = {
  not_decision_maker: "not a decision maker", dm_unknown: "role unknown", influencer: "influencer, not the buyer", insufficient_data: "no company or domain",
  off_service: "asked for a service we do not sell", job_seeker: "job seeker or student", pre_score_below_min: "low fit score", company_not_found: "company not found",
  research_failed: "research failed", apollo_title_conflict: "Apollo lists a junior title", apollo_says_senior: "Apollo lists a senior title: check the role",
  apollo_knows_company: "research did not find the company, but Apollo lists it", too_large: "company too large", public_company: "publicly listed company",
  no_us_presence: "no US presence found", no_real_company: "no real company", no_us_link: "no US link found", junk_lead: "junk lead", company_inactive: "company closed per registry",
  company_status_unclear: "registry status unclear", company_found_by_name: "company found by the person's name only", fact_check_failed: "failed the fact check",
  needs_review: "needs a person to check", name_unreadable: "name unreadable", bank_account_only: "only wants a US bank account", visa_only: "visa or immigration ask only",
  wealth_management_only: "wealth management ask only", non_profit_or_course: "NGO, charity, coaching or course seller", no_contact: "no phone or email",
  generic_company: "generic company name", domain_mismatch: "website does not match the company name", local_india_only: "small local business, India only",
  website_not_live: "website does not load or is for sale", company_mismatch: "research found a different business", big_company_employee: "probably an employee of a big company",
  research_inconsistent: "the research contradicts itself", duplicate_lead: "duplicate lead",
};
export const reasonText = (code: string): string => REASONS[code] ?? code.replace(/^gate:/, "").replace(/_/g, " ");

const ist = (iso: string): string => {
  const d = new Date(Date.parse(iso) + 330 * 60_000);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]} ${d.getUTCFullYear()} ${d.toISOString().slice(11, 16)}`;
};
const MORE = "(more in Sales OS)";
/** Cut at whole lines (a single long line at a word) so it fits the field; characters that do not fit one UTF-16 unit are never split. */
export function fit(text: string, max: number): string | null {
  const t = text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
  if (!t) return null;
  if (t.length <= max) return t;
  const room = max - MORE.length - 1;
  let cut = t.slice(0, room);
  const nl = cut.lastIndexOf("\n"), sp = cut.lastIndexOf(" ");
  if (nl > room / 2) cut = cut.slice(0, nl); else if (sp > room / 2) cut = cut.slice(0, sp);
  return `${cut.replace(/[\ud800-\udbff]$/, "").trimEnd()}${nl > room / 2 ? "\n" : " "}${MORE}`;
}
const line = (label: string, v: unknown): string[] => {
  const s = Array.isArray(v) ? v.filter(Boolean).join("; ") : v === null || v === undefined ? "" : String(v).trim();
  return s && s !== "unknown" ? [`${label}: ${s}`] : [];
};
const list = (label: string, items: string[]): string[] => (items.length ? ["", `${label}:`, ...items.map((x) => `- ${x}`)] : []);

interface Facts { lead: ListedLead | null; rows: ResearchRecord[]; a?: Assignment; cfg: AllocConfig; all: Record<string, Assignment> }
interface Built { own: Omit<LeadPushOwn, "readyAt" | "updatedAt">; fill: LeadPushFill; /** What the stricter rules (strictFill) say against a value in `fill`. */ problems: Partial<Record<FillKey, FillProblem>>; /** Has a tier and is nobody's duplicate: the CRM may allocate it, on hold or not (the user, 24 Dec 2026). */ ready: boolean; passed: boolean; readyAt?: string; empty: boolean }

/** Facts about the company or person are not used to fill CRM fields when the research may be about someone else. */
const DOUBT = new Set(["company_mismatch", "domain_mismatch", "company_not_found", "fact_check_failed", "research_inconsistent", "company_found_by_name", "junk_lead", "name_unreadable"]);

/** The same person is already an older researched, open lead. Never a lead someone already has, or one a manager approved. */
async function isDuplicate(deps: Deps, id: string, lead: ListedLead, gate: GateResult, a?: Assignment): Promise<boolean> {
  if (gate.reasons.includes("duplicate_lead")) return true;
  if (a || gate.review?.at) return false;
  const d = await findResearchedDuplicate(deps, { id, email: lead.email, phone: lead.phone });
  return !!d && d.leadId < id;
}

export async function buildPush(deps: Deps, id: string, f: Facts): Promise<Built> {
  const s = deps.stores;
  const r = effective(f.rows);
  const gate: GateResult | undefined = r?.gate;
  const done = f.rows.find((x) => x.status === "done" && x.data);
  const d: ResearchData | undefined = done?.data;
  const [enr, contacts, manual, notes, tasks, acts, talks, mails, audits, patch] = await Promise.all([
    s.enrichment.forLead(id, 100), revealedContacts(deps, id), s.kv.get(`lead:linkedin:${id}`),
    s.overlay?.notesFor({ type: "lead", id }) ?? [], s.overlay?.tasksFor({ type: "lead", id }) ?? [], s.overlay?.activitiesFor({ type: "lead", id }, 50) ?? [],
    s.conversations.forRecord?.({ type: "lead", id }, 20) ?? [], s.kv.get(`mail:lead:${id}`), s.audit.forRecord({ type: "lead", id }, 100), s.overlay?.getRecord("lead", id) ?? null,
  ]);
  const json = <T>(raw: string | null, no: T): T => { try { return raw ? (JSON.parse(raw) as T) : no; } catch { return no; } };
  const profile = mergeProfile(id, enr).fields as Record<string, { value: unknown; source?: string } | undefined>;
  const linkedin = byHandUrl(manual);
  const tier = tierOfPriority(gate?.priority);
  const pass = gate?.outcome === "pass", hold = !!gate && !pass;
  const duplicate = !!tier && !!f.lead && await isDuplicate(deps, id, f.lead, gate!, f.a);
  const name = (key: string | null | undefined) => f.cfg.reps.find((x) => x.key === key)?.name ?? key ?? "";

  // ---- research
  const c = d?.company, t = d?.details ?? undefined, out = d?.outreach;
  const research: string[] = [];
  if (d && c) {
    research.push(...line("Company", c.summary), ...line("Website", c.website), ...line("Industry", c.industry), ...line("Head office", c.hqCountry), ...line("Employees", c.employeeRange),
      ...line("Revenue", t?.revenueRange), ...line("Revenue basis", t?.revenueBasis), ...line("US presence", c.usPresence), ...line("India presence", c.indiaPresence), ...line("Founded", t?.foundedYear),
      ...line("Stage", t?.businessStage?.replace(/_/g, " ")), ...line("Legal form", t?.legalForm?.replace(/_/g, " ")), ...line("Customers", t?.revenueGeography?.replace(/_/g, " ")), ...line("Funding", t?.funding),
      ...line("Registry id", t?.registryId), ...line("Registered name", d.verification?.registry.legalName), ...line("Registry status", d.verification?.registry.status), ...line("Address", t?.hqAddress),
      ...line("US office", t?.usOffice), ...line("India office", t?.indiaOffice), ...line("Public phone", t?.publicPhone), ...line("Public email", t?.publicEmail), ...line("Company LinkedIn", t?.companyLinkedinUrl),
      ...line("Finance head", d.financeTeam?.hasFinanceHead), ...line("Finance head name", d.financeTeam?.financeHeadName), ...line("Finance team", d.financeTeam?.note),
      ...line("Open finance roles", t?.openFinanceRoles), ...line("About the contact", t?.pocBackground), ...line("Role check", d.poc.reasoning), ...line("Research confidence", d.confidence));
    research.push(...list("Why now", (d.triggers ?? []).map((x) => [x.detail, x.date, x.sourceUrl].filter(Boolean).join(" | "))), ...list("Signals", c.signals), ...list("US / India evidence", c.crossBorderEvidence),
      ...list("Recent news", (t?.recentNews ?? []).map((x) => [x.headline, x.date, x.url].filter(Boolean).join(" | "))), ...list("Ask on the call", out?.discoveryQuestions ?? []));
  }
  const found: string[] = [];
  for (const [k, label] of [["title", "Title"], ["email", "Work email"], ["personalEmail", "Personal email"], ["phone", "Phone"], ["linkedinUrl", "LinkedIn"], ["seniority", "Seniority"], ["industry", "Industry"], ["employeeCount", "Employees"], ["companyRevenue", "Company revenue (USD)"], ["companyDomain", "Company website"], ["companyCountry", "Company country"], ["technologies", "Technologies"]] as const) {
    const v = profile[k]; if (v?.value !== undefined && v.value !== null && v.value !== "") found.push(`${label}: ${Array.isArray(v.value) ? v.value.join(", ") : String(v.value)}${v.source ? ` (${v.source})` : ""}`);
  }
  if (linkedin) found.push(`LinkedIn: ${linkedin} (added by hand)`);
  research.push(...list("Contact details found", found));
  const people = new Map<string, string>();
  for (const p of [...(d?.decisionMakers ?? []), ...(d?.contacts ?? [])]) { const k = p.name.toLowerCase(); if (!people.has(k)) people.set(k, [p.name, p.title, p.decisionMaker === "yes" ? "decision maker" : null, p.linkedinUrl].filter(Boolean).join(" | ")); }
  for (const p of contacts as unknown as Array<Record<string, unknown>>) { const n = String(p.name ?? ""); people.set(n.toLowerCase() || JSON.stringify(p).slice(0, 40), [n, p.title, p.email, p.phone, p.linkedinUrl].filter((x) => typeof x === "string" && x).join(" | ")); }
  research.push(...list("Other people at the company", [...people.values()]));
  const fc = d?.factCheck as { claims?: Array<{ text?: string; verdict?: string; sourceUrl?: string }> } | null | undefined;
  research.push(...list("Fact check", (fc?.claims ?? []).map((x) => [x.verdict, x.text, x.sourceUrl].filter(Boolean).join(" | "))), ...list("Sources", (d?.sources ?? []).map((x) => [x.url, x.note].filter(Boolean).join(" | "))));

  // ---- history, newest first
  const h: Array<{ at: string; text: string }> = [];
  for (const e of f.a?.log ?? []) {
    const who = name(e.rep), why = e.reason ? ` (${reasonText(e.reason)})` : "", by = e.by ? ` by ${e.by}` : "";
    const text = e.kind === "assigned" ? `Given to ${who}${e.via ? `, from ${name(e.via)}'s share` : ""}${why}` : e.kind === "reassigned" ? `Moved to ${who}${why}` : e.kind === "override" ? `${e.detail ? `Moved: ${e.detail}` : `Moved to ${who}`}${by}${why}`
      : e.kind === "manager_queue" ? `Sent to the managers, nobody free${why}` : e.kind === "miss" ? `Not called in time by ${who}` : e.kind === "outcome" ? `Call outcome: ${(e.detail ?? "").replace(/_/g, " ")}${by}`
      : e.kind === "tier_change" ? `${e.detail ?? "Tier changed"}${why}` : e.kind === "reopened" ? "Ready again" : e.kind === "call" ? `Called${who ? ` by ${who}` : ""}${e.detail ? `: ${e.detail}` : ""}` : null; // reminders and owner syncs are left out
    if (text) h.push({ at: e.at, text });
  }
  if (gate?.review?.at) h.push({ at: gate.review.at, text: `${gate.review.decision === "approve" ? "Approved" : "Rejected"} by ${gate.review.by}${gate.review.note ? `: ${gate.review.note}` : ""}` });
  for (const x of f.rows) {
    if (x.status === "done" && x.completedAt) h.push({ at: x.completedAt, text: "Researched" });
    for (const [part, v] of Object.entries(x.feedback ?? {})) if (v) h.push({ at: v.at, text: `Research marked ${v.verdict} (${part}) by ${v.byName ?? v.by}${v.note ? `: ${v.note}` : ""}` });
  }
  for (const x of audits) if (x.action === "lead.status") { const v = (x.fields as Record<string, { before?: unknown; after?: unknown; by?: unknown }>).leadStatus; if (v?.after) h.push({ at: x.at, text: `Status set in Sales OS: ${String(v.before ?? "none")} to ${String(v.after)}${v.by ? ` by ${String(v.by)}` : ""}` }); }
  for (const n of notes) h.push({ at: n.createdAt, text: `Note: ${[n.title, n.body].filter(Boolean).join(": ")}` });
  for (const x of tasks) h.push({ at: x.createdAt, text: `Task: ${x.subject}${x.dueAt ? `, due ${ist(x.dueAt)}` : ""}, ${x.status}` });
  for (const x of acts as unknown as Array<{ timestamp: string; type?: string; subject?: string; summary?: string }>) h.push({ at: x.timestamp, text: [x.type, x.subject, x.summary].filter(Boolean).join(": ") });
  for (const x of talks) h.push({ at: x.meetingTime, text: `Meeting: ${x.summary}` });
  const mailRows = json<unknown>(mails, []);
  for (const x of (Array.isArray(mailRows) ? mailRows : []) as Array<{ at: string; dir: string; rep: string | null }>) h.push({ at: x.at, text: x.dir === "out" ? `Email sent${x.rep ? ` by ${name(x.rep)}` : ""}` : "Email from the lead" });
  const top: string[] = [];
  if (f.a && !f.a.closed) top.push(f.a.rep ? `Now with: ${name(f.a.rep)}` : "Now: waiting for a manager to assign it");
  if (f.a?.outcome) top.push(`Last call outcome: ${f.a.outcome.replace(/_/g, " ")}`);
  if (f.a?.callbackAt) top.push(`Call back at: ${ist(f.a.callbackAt)}`);
  const wait = localStatusOf(patch); if (wait) top.push(`Status picked in Sales OS, not in the CRM: ${wait.to}`);
  const history = [...top, ...h.filter((x) => x.at).sort((x, y) => y.at.localeCompare(x.at)).map((x) => `${ist(x.at)}: ${x.text.replace(/\s*\n\s*/g, " ")}`)];

  // ---- empty CRM fields: only facts we are sure are about this person and company
  const wrong = (p: "company" | "poc") => f.rows.some((x) => x.feedback?.[p]?.verdict === "wrong");
  const titleDoubt = !!gate && [...gate.reasons, ...gate.matchedSignals].some((x) => x === "apollo_title_conflict" || x === "apollo_title_overrides" || x === "apollo_says_senior");
  const sure = !!gate && !gate.reasons.some((x) => DOUBT.has(x)) && !(gate.failedGates ?? []).some((x) => DOUBT.has(x)) && c?.identityMatch !== "mismatch" && gate.review?.decision !== "reject";
  const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() && v.trim().length <= max ? v.trim() : undefined);
  const val = (k: string) => profile[k]?.value;
  const num = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= max ? Math.round(v) : undefined);
  /** A head count that our research contradicts is not put in the CRM. */
  const inRange = (n: number | undefined, range: string | undefined) => { const m = /^(\d+)(?:-(\d+)|\+)$/.exec(range ?? ""); return n === undefined || !m || (n >= Number(m[1]) && n <= (m[2] ? Number(m[2]) : Infinity)) ? n : undefined; };
  const mail = [val("personalEmail"), val("email")].map((v) => str(v, 100)).find((v) => v && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.toLowerCase() !== (f.lead?.email ?? "").trim().toLowerCase());
  const fill: LeadPushFill = {};
  const put = <K extends keyof LeadPushFill>(k: K, v: LeadPushFill[K] | undefined) => { if (v !== undefined) fill[k] = v; };
  put("linkedinUrl", url(linkedin));
  if (sure && !wrong("poc")) { if (!titleDoubt) put("title", cleanTitle(val("title")) ?? (d?.check?.verified?.includes("pocRole") ? cleanTitle(d.poc.confirmedTitle) : undefined)); if (!fill.linkedinUrl) put("linkedinUrl", url(val("linkedinUrl")) ?? (d?.poc.linkedinFound ? url(d.poc.linkedinUrl) : undefined)); put("secondaryEmail", mail); }
  if (sure && !wrong("company")) { put("employeeCount", inRange(num(val("employeeCount"), 999_999_999), c?.employeeRange)); put("annualRevenue", t?.revenueBasis === "stated" && (t.annualRevenueUsd ?? 0) >= MIN_REVENUE && d?.check?.verified?.includes("company") ? num(t.annualRevenueUsd, MAX_REVENUE) : undefined); } // estimates are never put in the CRM's revenue field

  const dm = d ? { yes: "Yes", likely: "Likely", unlikely: "Unlikely", unknown: "Not known" }[d.poc.decisionMaker] : gate?.dm === "decision_maker" ? "Yes" : gate?.dm === "not_decision_maker" ? "Unlikely" : null;
  const reason = [gate?.tierReason, hold && gate.reasons.length ? `On hold: ${gate.reasons.map(reasonText).join(", ")}` : null].filter(Boolean).join("\n");
  const base = deps.env.CONSOLE_BASE_URL.replace(/\/+$/, "");
  return {
    own: {
      tier, result: pass ? "Pass" : hold ? "Hold" : null, reason: fit(reason, SMALL), score: typeof gate?.preScore === "number" ? Math.round(gate.preScore) : null,
      decisionMaker: dm ? fit([dm, d?.poc.confirmedTitle].filter(Boolean).join(": "), LINE) : null, summary: fit(c?.summary ?? "", SMALL),
      talkingPoints: fit([out?.openingLine, ...(out?.talkingPoints ?? []).map((x) => `- ${x}`)].filter(Boolean).join("\n"), SMALL),
      research: fit(research.join("\n"), LARGE), history: fit(history.join("\n"), LARGE), duplicate, link: `${base}/leads/${id}`,
    },
    fill, problems: problemsOf(deps, f.lead, fill, d, enr, url(linkedin)), ready: !!tier && !duplicate, passed: pass, ...(done?.completedAt ?? gate?.evaluatedAt ? { readyAt: done?.completedAt ?? gate!.evaluatedAt } : {}), empty: !gate && !d && !f.a && !found.length && !history.length,
  };
}
/** A person's LinkedIn page, as it may go into the CRM. */
const url = (v: unknown): string | undefined => { const u = typeof v === "string" ? v.trim() : ""; return u && u.length <= 450 && /^https?:\/\/([a-z]+\.)?linkedin\.com\/in\/[^\s]+$/i.test(u) ? u : undefined; };
/** The LinkedIn link a person here typed (kv lead:linkedin:<id>). */
const byHandUrl = (raw: string | null): string | undefined => { try { return raw ? (JSON.parse(raw) as { url?: string } | null)?.url : undefined; } catch { return undefined; } };
function problemsOf(deps: Deps, lead: ListedLead | null, fill: LeadPushFill, data: ResearchData | undefined, enrichments: EnrichmentRecord[], byHand?: string): Built["problems"] {
  const p = fillProblems(fill, { lead, ...(data ? { data } : {}), enrichments, freeMailDomains: deps.config.enrichment.gate.freeMailDomains });
  if (byHand && fill.linkedinUrl === byHand) delete p.linkedinUrl; // a person here added it
  return p;
}
/** What may go into empty CRM fields now. A first verdict fills nothing under the stricter rules: each field is filled once, and the fact check is still running. */
const allowedFill = (b: Pick<Built, "own" | "fill" | "problems">, pc: CrmPushConfig): LeadPushFill =>
  !pc.strictFill ? b.fill : b.own.reason?.includes(EARLY_NOTE) ? {} : Object.fromEntries(Object.entries(b.fill).filter(([k]) => !b.problems[k as FillKey])) as LeadPushFill;
/** Always over the fill before the stricter rules, so switching them on or off sends no lead again.
 *  The fills count only once they may be made, so passing the guard check sends them. */
const hashOf = (b: Pick<Built, "own" | "fill" | "ready">, mayFill: boolean) => createHash("sha256").update(JSON.stringify([b.own, mayFill ? b.fill : {}, b.ready])).digest("base64url").slice(0, 32);

const isCrmId = (id: string) => !!id && !id.startsWith("local_");
/** First verdicts of new leads whose fact check is still running (in memory: after a restart the research runs again anyway). */
const early = new Map<string, ResearchRecord>();
export const EARLY_NOTE = "First result: the fact check is still running and may change it.";
/** Sends a new lead's first verdict while its fact check still runs, so the CRM can allocate in time. The checked result replaces it. Never throws. */
export async function sendEarly(deps: Deps, rec: ResearchRecord, data: ResearchData, gate: GateResult): Promise<void> {
  try {
    if (!deps.stores.crmPush || !deps.crm.pushLeadData || (await loadPushConfig(deps)).mode === "off") return;
    if ((await deps.stores.research.get(rec.id))?.status !== "requested") return; // finished meanwhile
    early.set(rec.zohoLeadId, { ...rec, status: "done", data, gate: { ...gate, tierReason: [gate.tierReason, EARLY_NOTE].filter(Boolean).join(" ") }, completedAt: deps.clock.now().toISOString() });
    await changed(deps, () => rec.zohoLeadId);
  } catch (e) { deps.log.warn({ leadId: rec.zohoLeadId, err: String(e) }, "crm push: first verdict not sent; the finished one will be"); }
}
export const dropEarly = (leadId: string): void => { early.delete(leadId); };

/** The first verdict counts only while its own research run is unfinished; after that it is thrown away, however late it was put there. */
function withEarly(id: string, rows: ResearchRecord[]): ResearchRecord[] {
  const e = early.get(id);
  if (!e) return rows;
  if (rows.some((x) => x.id === e.id && x.status === "requested")) return [e, ...rows];
  early.delete(id);
  return rows;
}
async function facts(deps: Deps, ids: string[]): Promise<(id: string) => Promise<Facts>> {
  const [cfg, all, rows, copy] = await Promise.all([loadConfig(deps), loadAll(deps), deps.stores.research.forLeads(ids), deps.stores.leadMirror?.query({ ids, limit: Math.max(1, ids.length) }).catch(() => null)]);
  const leads = new Map((copy?.items ?? []).map((l) => [l.id, l]));
  return async (id) => ({ lead: leads.get(id) ?? ((await deps.crm.getLead(id)) as ListedLead | null), rows: withEarly(id, rows[id] ?? []), ...(all[id] ? { a: all[id] } : {}), cfg, all });
}

// ---------------------------------------------------------------- sending
type Outcome = "sent" | "same" | "not_in_scope" | "gone" | "converted" | "empty" | "busy" | "too_early" | "later";
const later = (deps: Deps, minutes: number) => new Date(deps.clock.now().getTime() + minutes * 60_000).toISOString();
async function pushOne(deps: Deps, row: CrmPushRow, pc: CrmPushConfig, factsOf: () => Promise<Facts>, force = false): Promise<Outcome> {
  const store = deps.stores.crmPush!, id = row.leadId, upTo = row.dirtyAt ?? deps.clock.now().toISOString();
  const { error: _e, nextTryAt: _n, ...clean } = row;
  const settle = async (o: Outcome, extra: Partial<CrmPushRow> = {}) => { await store.save({ ...clean, fails: 0, ...extra }, upTo); return o; };
  let began: CrmPushRow | null = null; // what was written down right before the write
  try {
    const f = await factsOf();
    if (!f.lead && !row.pushedAt) return settle("gone");
    const created = f.lead?.createdAt ?? f.a?.createdAt;
    const isNew = !!pc.from && !!created && created >= pc.from;
    if (pc.mode === "on" && !pc.load && !isNew && !row.pushedAt && !(pc.loadSince && created && created >= pc.loadSince)) {
      if (created) return settle("not_in_scope");
      await store.save({ ...clean, nextTryAt: later(deps, 1) }); return "too_early"; // when it came in is known once the copy of the CRM has it
    }
    const b = await buildPush(deps, id, f);
    // Its verdict was sent and the research is running again (e.g. after a restart): the CRM keeps what it has until that is done.
    if (row.pushedAt && !b.own.result && f.rows.some((x) => x.status === "requested")) { await store.save({ ...clean, nextTryAt: later(deps, 1) }); return "too_early"; }
    if (b.empty && !row.pushedAt && !force) return settle("empty");
    const hash = hashOf(b, !!pc.guardAt);
    if (row.hash === hash && !row.startedAt) return settle("same");
    // Leads on hold sent before they got a Ready At too: nothing else is new for these old leads, so they wait for free credits like the load.
    if (!isNew && !row.startedAt && !b.passed && !loadMayRun() && row.hash === hashOf({ ...b, ready: false }, !!pc.guardAt)) return settle("later");
    const now = deps.clock.now().toISOString();
    const readyAt = b.ready ? row.readyAt ?? (isNew ? now : b.readyAt ?? now) : null;
    // Other leads of the same person or company: looked up only when sending (they change without this lead changing). No names or
    // companies: whoever may see this lead in the CRM may not be allowed to see the other one.
    const rel = f.lead ? await findRelatedLeads(deps, { id, email: f.lead.email, phone: f.lead.phone }).catch(() => []) : [];
    const relText = list("Related leads", rel.map((r) => `same ${r.by}, ${r.kind.replace(/_/g, " ")}: ${deps.env.CONSOLE_BASE_URL.replace(/\/+$/, "")}/leads/${r.leadId}`)).join("\n").trim();
    const own: LeadPushOwn = { ...b.own, research: relText ? fit([relText, b.own.research].filter(Boolean).join("\n\n"), LARGE) : b.own.research, readyAt, updatedAt: now };
    // Each empty field is filled once in a lead's life: when a person clears it later, it stays cleared.
    const fill = pc.guardAt ? Object.fromEntries(Object.entries(allowedFill(b, pc)).filter(([k]) => !(k in row.filled))) as LeadPushFill : {};
    const opts: LeadPushOptions = {
      workflows: pc.workflows && isNew,
      beforeWrite: async (live) => {
        // The last unanswered write was filling it, and that very value is there now: it landed.
        const landed = Object.fromEntries(Object.entries(row.filling ?? {}).filter(([k, v]) => live.now[k as FillKey] === v)) as LeadPushFill;
        const s: CrmPushRow = { ...clean, startedAt: deps.clock.now().toISOString(), filled: { ...row.filled, ...landed }, filling: live.fill };
        if (isOwnWrite(live.lastActivityAt, row)) s.crmModifiedAt = live.lastActivityAt!; // an earlier write of ours that did land: the saved times stay
        else if (live.lastActivityAt) s.savedActivityAt = live.lastActivityAt; else delete s.savedActivityAt;
        if (live.modifiedAt && !isOwnWrite(live.modifiedAt, row)) s.savedModifiedAt = live.modifiedAt;
        await store.save(s); // before the CRM is written: an answer that never comes back is still recognised as ours
        began = s;
      },
    };
    let r = await deps.crm.pushLeadData!(id, own, fill, opts), fillLater = false;
    // The lead was changed a moment ago: our own fields go now (they replace nothing), the empty ones a minute later.
    if (r.status === "busy" && Object.keys(fill).length) { r = await deps.crm.pushLeadData!(id, own, {}, opts); fillLater = r.status === "written"; }
    if (r.status === "gone" || r.status === "converted") return settle(r.status, { hash });
    if (r.status === "busy") { await store.save({ ...clean, nextTryAt: later(deps, 1 / 6) }); soon(deps, 11_000); return "busy"; }
    const { startedAt: _s, filling, readyAt: _r, ...rest } = (began ?? clean) as CrmPushRow;
    if (fillLater) delete rest.hash;
    await store.save({ ...rest, fails: 0, ...(fillLater ? { nextTryAt: later(deps, 1) } : { hash }), pushedAt: now, filled: { ...rest.filled, ...(filling ?? {}) }, ...(r.modifiedAt ? { crmModifiedAt: r.modifiedAt } : {}), ...(readyAt ? { readyAt } : {}) }, fillLater ? undefined : upTo);
    return "sent";
  } catch (e) {
    const err = e as Error;
    // The CRM said no: nothing was written. Any other error: the write may have landed, so what was written down stays.
    const cur = began && err.name !== "ZohoValidationError" ? (began as CrmPushRow) : clean;
    const fails = row.fails + 1;
    await store.save({ ...cur, fails, error: String(err.message).slice(0, 300), nextTryAt: later(deps, Math.min(6 * 60, 2 ** Math.min(fails, 9))) });
    throw e;
  }
}

const owner = randomUUID();
/** Renewed with every small batch. Short: a copy stopped in the middle of a run (every deploy) leaves it behind, and new leads would wait for it. */
const LEASE_MS = 60_000;
let busyHere = false;
/** One run at a time over every copy of the service. */
async function alone<T>(deps: Deps, fn: () => Promise<T>): Promise<T | null> {
  if (busyHere) return null;
  busyHere = true;
  const kv = deps.stores.kv;
  try {
    if (kv.tryLease && !(await kv.tryLease(LEASE, owner, LEASE_MS))) return null;
    try { return await fn(); } finally { await kv.releaseLease?.(LEASE, owner); }
  } finally { busyHere = false; }
}

/** The one-time load stops below this many CRM credits (shared by every app of the company) and goes on by itself above it. New and changed leads are always sent. */
export const LOAD_MIN_CREDITS = 40_000;
const loadMayRun = (): boolean => (lastLeft("zoho") ?? Infinity) >= LOAD_MIN_CREDITS && !refusedLately("zoho");

export interface PushRun { sent: number; failed: number; checked: number }
async function flush(deps: Deps, pc0: CrmPushConfig, limit = PER_RUN): Promise<PushRun> {
  const pc = { ...pc0, load: pc0.load && loadMayRun() };
  if (refusedLately("zoho")) delete pc.loadSince;
  const out: PushRun = { sent: 0, failed: 0, checked: 0 };
  const start = Date.now(), store = deps.stores.crmPush!, seen = new Set<string>();
  while (out.checked < limit && Date.now() - start < RUN_MS) {
    // Asked again for every small batch, newest first: a lead researched just now never waits behind a big load.
    const now = deps.clock.now().toISOString();
    const due = pc.mode === "test" ? (await store.get(pc.testIds)).filter((r) => r.dirtyAt && (!r.nextTryAt || r.nextTryAt <= now)) : await store.due(now, PART + seen.size);
    const part = due.filter((r) => !seen.has(r.leadId)).slice(0, PART);
    if (!part.length) break;
    await deps.stores.kv.tryLease?.(LEASE, owner, LEASE_MS);
    part.forEach((r) => seen.add(r.leadId));
    const of = await facts(deps, part.map((r) => r.leadId));
    let stop = false, n = 0;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      while (!stop && n < part.length && Date.now() - start < RUN_MS) {
        const row = part[n++]!;
        try { out.checked++; if ((await pushOne(deps, row, pc, () => of(row.leadId))) === "sent") out.sent++; } catch (e) {
          out.failed++;
          const err = e as Error;
          deps.log.warn({ leadId: row.leadId, err: err.message }, "crm push: not sent, tried again later");
          if (err.name === "TransientError" || err.name === "OutcomeUnknownError") stop = true; // the CRM is slow or down: no more for now
        }
      }
    }));
    if (stop) break;
  }
  return out;
}

/** Every minute (scheduler): allocation changes, a slice of all leads compared, then what waits is sent. */
export async function crmPushTick(deps: Deps): Promise<PushRun | null> {
  const store = deps.stores.crmPush;
  if (!store || !deps.crm.pushLeadData) return null;
  const pc = await loadPushConfig(deps);
  if (pc.mode === "off") return null;
  return alone(deps, async () => {
    const now = deps.clock.now().toISOString(), kv = deps.stores.kv;
    if (pc.mode === "on") {
      const since = await kv.get(CURSOR), all = await loadAll(deps);
      const from = new Date(Date.parse(since ?? pc.from ?? now) - 2 * 60_000).toISOString();
      await store.mark(Object.values(all).filter((a) => !a.test && isCrmId(a.leadId) && a.log.some((e) => e.at > from)).map((a) => a.leadId), now);
      await kv.set(CURSOR, now);
      // Nothing stays missed: all leads in turn, a slice a minute; unchanged ones cost no CRM call.
      const ids = [...new Set([...(await deps.stores.research.leadIdsByGate({ gate: "pass" })), ...(await deps.stores.research.leadIdsByGate({ gate: "hold" })), ...Object.keys(all).filter((k) => !all[k]!.test)])].filter(isCrmId).sort();
      const after = (await kv.get(COMPARE)) ?? "";
      const slice = ids.filter((x) => x > after).slice(0, COMPARE_SLICE);
      await store.mark(slice, new Date(Date.parse(now) - 86_400_000).toISOString()); // dated a day back: real changes always go first
      await kv.set(COMPARE, slice.length < COMPARE_SLICE ? "" : slice[slice.length - 1]!);
    }
    const r = await flush(deps, pc);
    await tellIfLate(deps, r);
    return r;
  });
}
/** A lead that failed several times over about 15 minutes: the managers are told, once in six hours. */
async function tellIfLate(deps: Deps, r: PushRun): Promise<void> {
  if (!r.failed) return;
  const s = await deps.stores.crmPush!.stats();
  if (!s.stuck || deps.clock.now().getTime() - Date.parse((await deps.stores.kv.get(ALERTED)) ?? "1970-01-01") < 6 * 3_600_000) return;
  await deps.stores.kv.set(ALERTED, deps.clock.now().toISOString());
  await deps.notifier.notify("managers", `${s.stuck} lead${s.stuck === 1 ? "" : "s"} could not be sent to the CRM. Sales OS keeps trying. First error: ${s.errors[0]?.error ?? "not known"}`).catch(() => undefined);
}

// ---------------------------------------------------------------- the trigger
const timers = new WeakMap<object, ReturnType<typeof setTimeout>>();
/** Something about this lead was saved: it waits to be sent, and goes out a moment later. The id is asked for only when sending is on. */
async function changed(d: Deps, idOf: () => string | undefined | Promise<string | undefined>): Promise<void> {
  const store = d.stores.crmPush;
  if (!store || !d.crm.pushLeadData || (await loadPushConfig(d)).mode === "off") return;
  const id = await idOf();
  if (!id || !isCrmId(id)) return;
  await store.mark([id], d.clock.now().toISOString());
  soon(d, SOON_MS);
}
function soon(d: Deps, ms: number): void {
  if (timers.has(d.stores)) return;
  const t = setTimeout(() => {
    timers.delete(d.stores);
    void loadPushConfig(d).then(async (c) => { if (c.mode !== "off" && (await alone(d, () => flush(d, c, 30))) === null) soon(d, 2_000); }) // a run is going on: right after it
      .catch((e: unknown) => d.log.warn({ err: String(e) }, "crm push: the minute job sends it"));
  }, ms);
  t.unref?.();
  timers.set(d.stores, t);
}

/**
 * Wraps the stores in place so every save of lead data triggers a push, whoever makes it. The save itself is never changed, delayed by the
 * CRM or failed by this.
 */
export function watchStores(stores: Stores, deps: () => Deps): void {
  const after = <T extends object>(o: T, name: keyof T, idOf: (args: unknown[], result: unknown) => string | undefined | Promise<string | undefined>) => {
    const orig = (o[name] as unknown as (...a: unknown[]) => Promise<unknown>).bind(o);
    (o as Record<keyof T, unknown>)[name] = async (...a: unknown[]) => {
      const r = await orig(...a);
      try { await changed(deps(), () => idOf(a, r)); } catch (e) { deps().log.warn({ err: String(e) }, "crm push: change not marked (the regular compare finds it)"); }
      return r;
    };
  };
  const leadOf = (x: unknown) => (x as { zohoLeadId?: string } | null)?.zohoLeadId;
  const linked = (x: unknown) => { const l = x as { type?: string; id?: string } | undefined; return l?.type === "lead" ? l.id : undefined; };
  const byRow = async (a: unknown[]) => (await stores.research.get(String(a[0])))?.zohoLeadId;
  after(stores.research, "create", (a, r) => ((a[0] as { gate?: unknown }).gate && (r as { created?: boolean }).created ? leadOf(a[0]) : undefined));
  after(stores.research, "complete", (_a, r) => leadOf(r));
  after(stores.research, "setGate", byRow);
  after(stores.research, "setData", byRow);
  after(stores.research, "setFeedback", (_a, r) => leadOf(r));
  after(stores.enrichment, "complete", (_a, r) => leadOf(r));
  after(stores.conversations, "upsert", (a) => linked((a[0] as { linked?: unknown }).linked));
  after(stores.kv, "set", (a) => /^(?:contacts:lead|lead:linkedin|mail:lead):(.+)$/.exec(String(a[0]))?.[1]);
  if (stores.overlay) {
    after(stores.overlay, "addNote", (a) => linked((a[0] as { linked?: unknown }).linked));
    after(stores.overlay, "addTask", (a) => linked((a[0] as { linked?: unknown }).linked));
    after(stores.overlay, "completeTask", (a) => linked(a[1]));
    after(stores.overlay, "patch", (a) => (a[0] === "lead" ? String(a[1]) : undefined)); // a status picked or a lead edited here
    after(stores.overlay, "unpatch", (a) => (a[0] === "lead" ? String(a[1]) : undefined));
    after(stores.overlay, "addActivity", (a) => linked((a[0] as { linked?: unknown }).linked));
  }
}

// ---------------------------------------------------------------- admin
/** What would be sent. Sends nothing, reads the CRM's copy. */
export async function previewPush(deps: Deps, ids: string[]) {
  const all = await loadAll(deps), research = new Set([...(await deps.stores.research.leadIdsByGate({ gate: "pass" })), ...(await deps.stores.research.leadIdsByGate({ gate: "hold" }))].filter(isCrmId));
  const alloc = Object.keys(all).filter((k) => isCrmId(k) && !all[k]!.test);
  const o = deps.stores.overlay;
  const [leads, contacts, opps] = o ? await Promise.all([o.listRecords("lead"), o.listRecords("contact"), o.listRecords("opportunity")]) : [[], [], []];
  const of = await facts(deps, ids), pc = await loadPushConfig(deps);
  return {
    counts: { researched: research.size, allocated: alloc.length, total: new Set([...research, ...alloc]).size },
    onlyInSalesOs: { leads: leads.filter((x) => x.local).length, contacts: contacts.filter((x) => x.local).length, deals: opps.filter((x) => x.local).length, statusesWaiting: leads.filter((x) => localStatusOf(x)).length },
    leads: await Promise.all(ids.map(async (id) => { const f = await of(id), b = await buildPush(deps, id, f); return { id, name: [f.lead?.firstName, f.lead?.lastName].filter(Boolean).join(" "), ...b, fill: allowedFill(b, pc) }; })),
  };
}

/**
 * Proves on a test lead that the CRM refuses a write when the lead changed after it was read: writes once normally, then again pretending
 * the lead was read an hour ago. Only when the second one is refused may empty CRM fields be filled.
 */
export async function checkGuard(deps: Deps, id: string): Promise<{ ok: boolean; first: string; second: string }> {
  const pc = await loadPushConfig(deps);
  if (pc.mode !== "test" || !pc.testIds.includes(id)) throw Object.assign(new Error("not_a_test_lead"), { status: 409 });
  const store = deps.stores.crmPush!;
  const run = await alone(deps, async () => {
    // First an ordinary push, booked like any other one.
    const { hash: _h, nextTryAt: _n, ...row } = (await store.get([id]))[0] ?? { leadId: id, fails: 0, filled: {} };
    await store.mark([id], deps.clock.now().toISOString()); await store.save(row);
    const of = await facts(deps, [id]);
    const first = await pushOne(deps, (await store.get([id]))[0]!, pc, () => of(id), true);
    if (first !== "sent") return { first, second: "not tried" };
    // Then the same data again, as if the lead had been read an hour ago: it must be refused.
    const b = await buildPush(deps, id, await of(id)), saved = (await store.get([id]))[0]!;
    const again = await deps.crm.pushLeadData!(id, { ...b.own, readyAt: saved.readyAt ?? null, updatedAt: deps.clock.now().toISOString() }, {}, { pretendReadAt: new Date(deps.clock.now().getTime() - 3_600_000).toISOString() });
    if (again.status === "written") await store.save({ ...saved, ...(again.modifiedAt ? { crmModifiedAt: again.modifiedAt } : {}) }); // it was not refused: still our own write
    return { first: first as string, second: again.status as string };
  });
  if (!run) throw Object.assign(new Error("busy"), { status: 409 });
  const { first, second } = run, ok = first === "sent" && second === "busy";
  const cur = await loadPushConfig(deps);
  const { guardAt: _g, ...rest } = cur;
  await deps.stores.kv.set(CFG, JSON.stringify({ ...rest, ...(ok ? { guardAt: deps.clock.now().toISOString() } : {}) }));
  return { ok, first, second };
}
type TakenBack = Record<string, FillKey[]>;
/** Never guessed: a failed read throws, or saving the list again would lose what is in it. */
const takenBack = async (deps: Pick<Deps, "stores">): Promise<TakenBack> => JSON.parse((await deps.stores.kv.get(TAKEN_BACK)) ?? "{}") as TakenBack;
/** Every value we put in an empty CRM field, with what speaks against it by the stricter rules (on or off). Reads our own data only: no CRM call. */
export async function filledReport(deps: Deps, after = "", limit = 200) {
  const rows = (await deps.stores.crmPush?.filled(after, limit)) ?? [], ids = rows.map((r) => r.leadId);
  const [research, enrichments, copy, back] = await Promise.all([deps.stores.research.forLeads(ids), deps.stores.enrichment.forLeads(ids), ids.length ? deps.stores.leadMirror?.query({ ids, limit: ids.length }) : null, takenBack(deps)]);
  const leads = new Map((copy?.items ?? []).map((l) => [l.id, l]));
  return {
    next: rows.length === limit ? ids[ids.length - 1]! : null,
    items: await Promise.all(rows.map(async (r) => {
      const id = r.leadId, byHand = url(byHandUrl(await deps.stores.kv.get(`lead:linkedin:${id}`))), lead = leads.get(id) ?? null, data = (research[id] ?? []).find((x) => x.status === "done" && x.data)?.data, enr = enrichments[id] ?? [];
      const gone = new Set(back[id] ?? []), wrote = Object.fromEntries(Object.entries(r.filled).filter(([k]) => !gone.has(k as FillKey))) as LeadPushFill;
      return {
        id, name: [lead?.firstName, lead?.lastName].filter(Boolean).join(" "), company: lead?.company ?? null, website: lead?.domain ?? null, email: lead?.email ?? null, inCopy: !!lead,
        filled: wrote, takenBack: [...gone], problems: problemsOf(deps, lead, wrote, data, enr, byHand),
        research: data ? { title: data.poc.confirmedTitle ?? null, linkedin: data.poc.linkedinUrl ?? null, website: data.company.website ?? null, employees: data.company.employeeRange ?? null, revenue: data.details?.revenueRange ?? null, revenueBasis: data.details?.revenueBasis ?? null } : null,
        lookups: enr.filter((e) => e.status === "done" && e.data).map((e) => ({ provider: e.provider, ...matchedIn(e) })),
      };
    })),
  };
}

/**
 * Empties fields of one lead that still hold exactly what we put there. The values come from our own record of what we filled, never from
 * the caller; the adapter compares them with the CRM again and the CRM refuses the write when the lead changed meanwhile. The field stays
 * in that record, so it is never filled again. Booked like a push: it does not look like contact with the lead.
 */
export async function takeBack(deps: Deps, id: string, keys: FillKey[], o: { by: string; dryRun?: boolean }) {
  const store = deps.stores.crmPush;
  if (!store || !deps.crm.clearLeadFill) throw new Error("not_available");
  const wroteOf = (row: CrmPushRow | undefined, all: TakenBack) => { const gone = new Set(all[id] ?? []); return Object.fromEntries(keys.filter((k) => !gone.has(k) && row?.filled[k] !== undefined).map((k) => [k, row!.filled[k]])) as LeadPushFill; };
  if (o.dryRun) {
    const wrote = wroteOf((await store.get([id]))[0], await takenBack(deps));
    return Object.keys(wrote).length ? { id, wrote, ...(await deps.crm.clearLeadFill(id, wrote, { dryRun: true })) } : { id, wrote, status: "not_ours" as const, cleared: [], kept: {} };
  }
  const r = await alone(deps, async () => {
    const all = await takenBack(deps), row = (await store.get([id]))[0], wrote = wroteOf(row, all); // read before the CRM is written, so a failed read stops it here
    if (!row || !Object.keys(wrote).length) return { id, wrote, status: "not_ours" as const, cleared: [], kept: {} };
    // A push whose answer never came (those note what they were filling): the next push settles it first. An earlier take-back without an answer is simply done again.
    if (row.startedAt && row.filling) return { id, wrote, status: "busy" as const, cleared: [], kept: {} };
    let began: CrmPushRow | null = null;
    try {
      const done = await deps.crm.clearLeadFill!(id, wrote, { beforeWrite: async (live) => {
        const s: CrmPushRow = { ...row, startedAt: deps.clock.now().toISOString() };
        if (isOwnWrite(live.lastActivityAt, row)) s.crmModifiedAt = live.lastActivityAt!; else if (live.lastActivityAt) s.savedActivityAt = live.lastActivityAt; else delete s.savedActivityAt;
        if (live.modifiedAt && !isOwnWrite(live.modifiedAt, row)) s.savedModifiedAt = live.modifiedAt;
        await store.save(s); began = s;
      } });
      if (done.status === "cleared") {
        const { startedAt: _s, ...rest } = (began ?? row) as CrmPushRow;
        await store.save({ ...rest, ...(done.modifiedAt ? { crmModifiedAt: done.modifiedAt } : {}) });
      } else if (began) await store.save(row); // refused by the CRM: nothing was written
      // Empty already counts too: an earlier try landed without an answer, or a person emptied it. (undefined = the field is hidden from us.)
      const out = done.status === "cleared" || done.status === "nothing" ? (Object.keys(wrote) as FillKey[]).filter((k) => done.cleared.includes(k) || done.kept[k] === null || done.kept[k] === "") : [];
      if (out.length) {
        await deps.stores.kv.set(TAKEN_BACK, JSON.stringify({ ...all, [id]: [...new Set([...(all[id] ?? []), ...out])] }));
        await deps.stores.audit.append({ record: { type: "lead", id }, action: "lead.crm_fill_taken_back", fields: Object.fromEntries(out.map((k) => [k, { before: wrote[k], after: null }])),
          source: "console", workflowVersion: deps.env.WORKFLOW_VERSION, actorType: "human", actorId: o.by, reason: "A value Sales OS had put in an empty CRM field was wrong" });
      }
      return { id, wrote, ...done };
    } catch (e) {
      if (began && (e as Error).name === "ZohoValidationError") await store.save(row); // any other error: it may have landed, so what was written down stays
      throw e;
    }
  });
  return r ?? { id, wrote: {} as LeadPushFill, status: "busy" as const, cleared: [], kept: {} };
}
export async function pushStatus(deps: Deps) {
  const s = await deps.stores.crmPush?.stats();
  return { available: !!deps.stores.crmPush && !!deps.crm.pushLeadData, config: await loadPushConfig(deps), creditsLeft: lastLeft("zoho") ?? null, loadWaits: !loadMayRun(), ...(s ?? {}) };
}

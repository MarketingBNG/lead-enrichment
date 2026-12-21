/** GET /api/manager/overview: manager and ops_admin only. */
import type { FastifyInstance } from "fastify";
import { computeLeadSummary, computeOverview, recordKey } from "../../core/index.js";
import { mirrorReady } from "../../services/lead-mirror.js";
import type { CrmPort, ListLeadsResult } from "../../ports/index.js";
import type { Deps } from "../../deps.js";
import type { Lead, NextAction, Opportunity, RecordRef } from "../../schemas/canonical.js";
import { requireRole } from "../auth.js";
import { reportScope } from "../../services/dept-scope.js";
import type { RouteCtx } from "../types.js";

/**
 * Optional adapter capability (not yet on CrmPort; see foundation request): every Sales-OS-managed
 * lead and opportunity, INCLUDING closed ones (nurture, disqualified, converted, won, lost).
 * The funnel needs them; listActive* alone would always report won = lost = 0.
 */
export interface ManagedRecordsSource {
  listManagedRecords(): Promise<{ leads: Lead[]; opportunities: Opportunity[] }>;
}

export function hasManagedRecords(crm: CrmPort): crm is CrmPort & ManagedRecordsSource {
  return typeof (crm as Partial<ManagedRecordsSource>).listManagedRecords === "function";
}

/**
 * Lead counts per (status, owner, converted) for the Manager page. The mirror's grouped query ignores owner/status changes saved
 * only in Sales OS (Zoho read-only), so when such local patches exist the rows are tallied from patched leads, like the Leads list.
 */
export async function leadCountRows(deps: Deps): Promise<{ status: string | null; ownerId: string | null; converted: boolean; n: number }[]> {
  const mirror = deps.stores.leadMirror!;
  const patches = await deps.crm.leadPatchSnapshot?.();
  // Only a local owner change, or a status patch that is not a Sales OS status pick, is missing from the copy's own columns.
  // A status pick is written into the copy (services/lead-status.ts): the cheap grouped count already has it.
  const needTally = [...(patches?.values() ?? [])].some((r) => !r.local && ("ownerId" in r.patch || "converted" in r.patch || (("status" in r.patch || "legacyStatus" in r.patch) && !r.patch._localStatus)));
  if (!deps.crm.applyLeadPatches || !needTally) return mirror.statusOwnerCounts();
  const tally = new Map<string, { status: string | null; ownerId: string | null; converted: boolean; n: number }>();
  let cursor: string | null = "0";
  let seen = 0;
  while (cursor !== null && seen < 200_000) {
    const r: ListLeadsResult = await mirror.query({ order: "created_asc", limit: 2000, cursor, omit: ["description", "servicesRequired", "clientCategory", "consent"] });
    seen += r.items.length;
    cursor = r.nextCursor;
    for (const l of await deps.crm.applyLeadPatches(r.items, patches)) {
      const status = l.rawStatus ?? l.legacyStatus ?? null;
      const ownerId = l.ownerId ?? null;
      const converted = l.converted === true;
      const k = JSON.stringify([status, ownerId, converted]);
      const e = tally.get(k) ?? { status, ownerId, converted, n: 0 };
      e.n++;
      tally.set(k, e);
    }
  }
  if (cursor !== null) return mirror.statusOwnerCounts(); // too big to tally: fall back to the cheap (unpatched) counts
  return [...tally.values()];
}

export function registerManager(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  api.get<{ Querystring: { department?: string } }>("/manager/overview", { preHandler: requireRole("manager", "ops_admin") }, async (req) => {
    const scope = await reportScope(deps, req, req.query.department);
    const [leads, opportunities] = await Promise.all([deps.crm.listActiveLeads(), deps.crm.listActiveOpportunities()]);
    const refs: RecordRef[] = [
      ...leads.map((l) => ({ type: "lead" as const, id: l.id })),
      ...opportunities.map((o) => ({ type: "opportunity" as const, id: o.id })),
    ];
    const tasksByRecord: Record<string, NextAction[]> = {};
    for (const ref of refs) tasksByRecord[recordKey(ref)] = await deps.crm.openTasks(ref);
    const now = deps.clock.now();
    const overview = computeOverview({ leads, opportunities, tasksByRecord, now, sla: deps.config.sla });
    if (hasManagedRecords(deps.crm)) {
      // computeOverview filters to active records for stale/aging/coverage, so only the funnel changes.
      const all = await deps.crm.listManagedRecords();
      overview.funnel = computeOverview({ leads: all.leads, opportunities: all.opportunities, tasksByRecord: {}, now, sla: deps.config.sla }).funnel;
    } else {
      deps.log.warn({}, "manager overview: CRM adapter cannot list closed records; funnel counts active records only");
    }
    // Real lead numbers from the lead mirror (Zoho leads). Without a ready mirror the page says so instead of showing zeros.
    if (deps.stores.leadMirror && (await mirrorReady(deps))) {
      try { overview.leads = computeLeadSummary((await leadCountRows(deps)).filter((r) => scope.all || (!!r.ownerId && scope.ownerIds.has(r.ownerId))), deps.config.enrichment.excludedStatuses); }
      catch (e) { deps.log.warn({ err: String(e) }, "manager overview: lead summary failed"); }
    }
    if (!scope.all) {
      // Department: its owners only (stale, overdue and lead numbers). The funnel stays company-wide.
      const inDept = (r: { ownerId?: string }) => !!r.ownerId && scope.ownerIds.has(r.ownerId);
      overview.stale = overview.stale.filter(inDept);
      overview.overdue = overview.overdue.filter(inDept);
    }
    // Owner ids on this page are Zoho user ids: send their names so the page never shows a bare id.
    const ids = new Set<string>();
    for (const r of [...overview.stale, ...overview.overdue] as Array<{ ownerId?: string }>) if (r.ownerId) ids.add(r.ownerId);
    for (const o of overview.leads?.byOwner ?? []) if (o.ownerId) ids.add(o.ownerId);
    const users = ids.size ? await deps.crm.listUsers().catch(() => []) : [];
    const ownerNames: Record<string, string> = {};
    for (const u of users) if (ids.has(u.id) && (u.name || u.email)) ownerNames[u.id] = u.name || u.email!;
    return { ...overview, ownerNames, ...(scope.all ? {} : { department: { id: scope.departmentId, name: scope.departmentName } }) };
  });
}

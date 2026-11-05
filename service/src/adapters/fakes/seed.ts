/** Demo data for local dev mode (no credentials). Deterministic given the clock. */
import type { Clock } from "../../ports/index.js";
import type { FakeCrm } from "./fake-crm.js";

const DAY = 86_400_000;

export function seedDemo(crm: FakeCrm, clock: Clock): void {
  const now = clock.now().getTime();
  const iso = (offsetDays: number) => new Date(now + offsetDays * DAY).toISOString();

  crm.addUser({ id: "rep_1", name: "Riya Rep", email: "rep1@example.com", role: "salesperson", segments: ["smb"] });
  crm.addUser({ id: "rep_2", name: "Sam Rep", email: "rep2@example.com", role: "salesperson", segments: ["mid_market"] });
  crm.addUser({ id: "mgr_1", name: "Maya Manager", email: "mgr1@example.com", role: "manager" });
  crm.addUser({ id: "ops_1", name: "Omar Ops", email: "ops1@example.com", role: "ops_admin" });

  // Managed leads
  crm.addLead({ id: "lead_demo_1", source: "apollo", sourceRecordId: "ap_1", company: "Acme Analytics", domain: "acme-analytics.example", firstName: "Ana", lastName: "Lopez", title: "CFO", email: "ana@acme-analytics.example", industry: "Software", employeeCount: 120, country: "US", icpFit: 82, priority: "P1", status: "new_enriched", salesOsManaged: true, enrichedAt: iso(-1) });
  crm.addLead({ id: "lead_demo_2", source: "clay", sourceRecordId: "cl_1", company: "Birch Logistics", domain: "birch.example", firstName: "Ben", lastName: "Okafor", title: "Head of Finance", email: "ben@birch.example", industry: "Logistics", employeeCount: 340, country: "GB", icpFit: 68, priority: "P2", ownerId: "rep_1", status: "assigned", salesOsManaged: true, enrichedAt: iso(-3), nextAction: "Prepare outreach", nextActionAt: iso(1) });
  crm.addLead({ id: "lead_demo_3", source: "apollo", sourceRecordId: "ap_2", company: "Cedar Health", domain: "cedar.example", firstName: "Chen", lastName: "Wei", title: "Controller", email: "chen@cedar.example", industry: "Healthcare", employeeCount: 900, country: "US", icpFit: 74, priority: "P2", ownerId: "rep_2", status: "contacted", salesOsManaged: true, enrichedAt: iso(-10), lastContactedAt: iso(-8), nextAction: "Follow up", nextActionAt: iso(-1) });
  // Legacy leads (not managed, non-canonical status)
  crm.addLead({ id: "lead_legacy_1", source: "legacy", company: "Delta Retail", domain: "delta.example", lastName: "Dsouza", email: "d@delta.example", status: null, legacyStatus: "Attempted to Contact", ownerId: "rep_1" });
  crm.addLead({ id: "lead_legacy_2", source: "legacy", company: "Echo Media", lastName: "Evans", status: null, legacyStatus: "Contact in Future" });

  // Accounts, contacts and opportunities across stages
  const stages = [
    { stage: "discovery", owner: "rep_1", amount: undefined, evidence: undefined },
    { stage: "qualified_opportunity", owner: "rep_1", amount: 25_000, evidence: undefined },
    { stage: "proposal", owner: "rep_2", amount: 60_000, evidence: "Proposal sent" },
    { stage: "negotiation", owner: "rep_2", amount: 120_000, evidence: "Terms under review" },
    { stage: "won", owner: "rep_1", amount: 40_000, evidence: "Engagement letter signed" },
  ] as const;
  stages.forEach((s, i) => {
    const n = i + 1;
    const account = crm.addAccount({ id: `acct_demo_${n}`, name: `Demo Co ${n}`, domain: `democo${n}.example`, ownerId: s.owner });
    const contact = crm.addContact({ id: `contact_demo_${n}`, accountId: account.id, firstName: "Pat", lastName: `Buyer${n}`, email: `pat${n}@democo${n}.example`, ownerId: s.owner });
    crm.addOpportunity({
      id: `opp_demo_${n}`, name: `Demo Co ${n} - Advisory`, accountId: account.id, contactId: contact.id, stage: s.stage,
      amount: s.amount, ownerId: s.owner, salesOsManaged: true, stageEvidence: s.evidence,
      nextAction: s.stage === "won" ? undefined : "Next step call", nextActionAt: s.stage === "won" ? undefined : iso(n - 2),
      discovery: { problemStatement: "Month-end close takes too long", stakeholders: ["CFO"] },
      stageEnteredAt: iso(-7 * n), lastActivityAt: iso(-n),
      handoverStatus: s.stage === "won" ? "pending" : undefined,
    });
  });
  // Legacy delivery-stage deal
  crm.addOpportunity({ id: "opp_legacy_1", name: "Legacy Project", stage: null, legacyStage: "Project In Progress", ownerId: "rep_2" });
}

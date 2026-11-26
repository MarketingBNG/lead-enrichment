/** Demo data for local dev mode (no credentials). Deterministic given the clock. */
import type { Clock, ReviewStore } from "../../ports/index.js";
import type { ReviewItem } from "../../schemas/review.js";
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
  crm.addLead({ id: "lead_demo_1", leadSource: "Landing Page", servicesRequired: "Incorporation;Tax & Accounting", source: "apollo", sourceRecordId: "ap_1", company: "Acme Analytics", domain: "acme-analytics.example", firstName: "Ana", lastName: "Lopez", title: "CFO", email: "ana@acme-analytics.example", industry: "Software", employeeCount: 120, country: "US", icpFit: 82, priority: "P1", status: "new_enriched", salesOsManaged: true, enrichedAt: iso(-1) });
  crm.addLead({ id: "lead_demo_2", leadSource: "LinkedIn", servicesRequired: "CFO", source: "clay", sourceRecordId: "cl_1", company: "Birch Logistics", domain: "birch.example", firstName: "Ben", lastName: "Okafor", title: "Head of Finance", email: "ben@birch.example", industry: "Logistics", employeeCount: 340, country: "GB", icpFit: 68, priority: "P2", ownerId: "rep_1", status: "assigned", salesOsManaged: true, enrichedAt: iso(-3), nextAction: "Prepare outreach", nextActionAt: iso(1) });
  crm.addLead({ id: "lead_demo_3", leadSource: "Meta", servicesRequired: "Compliance", source: "apollo", sourceRecordId: "ap_2", company: "Cedar Health", domain: "cedar.example", firstName: "Chen", lastName: "Wei", title: "Controller", email: "chen@cedar.example", industry: "Healthcare", employeeCount: 900, country: "US", icpFit: 74, priority: "P2", ownerId: "rep_2", status: "contacted", salesOsManaged: true, enrichedAt: iso(-10), lastContactedAt: iso(-8), nextAction: "Follow up", nextActionAt: iso(-1) });
  // Legacy leads (not managed, non-canonical status)
  crm.addLead({ id: "lead_legacy_1", source: "legacy", company: "Delta Retail", domain: "delta.example", lastName: "Dsouza", email: "d@delta.example", status: null, legacyStatus: "Attempted to Contact", ownerId: "rep_1" });
  // Leads the gate holds (Held leads page)
  crm.addLead({ id: "lead_held_1", source: "legacy", company: "Fig Foods", domain: "fig.example", firstName: "Farah", lastName: "Khan", title: "Intern", email: "farah@fig.example", country: "IN", status: null, ownerId: "rep_1" });
  crm.addLead({ id: "lead_held_2", leadSource: "Landing Page", servicesRequired: "Virtual Office", source: "legacy", company: "Grove Labs", domain: "grove.example", firstName: "Gita", lastName: "Rao", title: "Accounts Executive", email: "gita@grove.example", country: "IN", status: null, ownerId: "rep_1" });
  crm.addLead({ id: "lead_held_3", source: "legacy", company: "", firstName: "Hari", lastName: "Shah", title: "Student", email: "hari@gmail.com", status: null });
  // Leads from campaigns for services we do not sell (Not our service tab)
  crm.addLead({ id: "lead_offsvc_1", leadSource: "Trademark Google Ads", source: "legacy", company: "", firstName: "Isha", lastName: "Mehta", email: "isha.m@gmail.com", status: null, legacyStatus: "Untouched Lead", ownerId: "rep_2" });
  crm.addLead({ id: "lead_offsvc_2", leadSource: "Hiring LinkedIn Ads", source: "legacy", company: "", firstName: "Jay", lastName: "Patel", email: "jay.p@gmail.com", status: null, legacyStatus: "Not Reachable" });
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

/** Dev only: open queue tasks on the demo records (direct map writes, so CRM write counters stay untouched). */
export function seedDemoTasks(crm: FakeCrm, clock: Clock): void {
  const now = clock.now().getTime();
  const iso = (offsetDays: number) => new Date(now + offsetDays * DAY).toISOString();
  const tasks = [
    { id: "task_demo_1", subject: "Call Ben about month-end close", type: "call", dueAt: iso(-2), ownerId: "rep_1", linked: { type: "lead" as const, id: "lead_demo_2" }, source: "system" as const, rationale: "No touch in 3 days" },
    { id: "task_demo_2", subject: "Send discovery recap", type: "email", dueAt: iso(1), ownerId: "rep_1", linked: { type: "opportunity" as const, id: "opp_demo_1" }, source: "human" as const },
    { id: "task_demo_3", subject: "Confirm budget owner", type: "call", dueAt: iso(-1), ownerId: "rep_1", linked: { type: "opportunity" as const, id: "opp_demo_2" }, source: "system" as const, rationale: "Stage requires a confirmed budget" },
    { id: "task_demo_4", subject: "Prepare proposal review", type: "meeting", dueAt: iso(2), ownerId: "rep_2", linked: { type: "opportunity" as const, id: "opp_demo_3" }, source: "human" as const },
  ];
  for (const t of tasks) crm.tasks.set(t.id, { ...t, status: "open" });
}

/** Dev only: one pending review item of every kind (rep_1, a few for mgr_1) so each console pane has data. */
export async function seedDemoReviews(reviews: ReviewStore): Promise<void> {
  type Seed = Omit<ReviewItem, "id" | "createdAt" | "status">;
  const items: Seed[] = [
    {
      kind: "outreach_draft", record: { type: "lead", id: "lead_demo_2" }, assigneeId: "rep_1", title: "Email to Ben Okafor (step 1)", idempotencyKey: "demo:outreach:1",
      payload: { channel: "email", sequenceStep: 0, subject: "Faster month-end close at Birch", toEmail: "ben@birch.example",
        body: "Hi Ben,\n\nTeams like yours at Birch Logistics often lose days at month-end reconciling freight accruals. We helped a similar logistics firm cut close time by 40%.\n\nWorth a 20-minute call next week?\n\nBest,\nRiya",
        talkingPoints: ["Close takes 9+ days", "Recent finance team growth"], riskFlags: ["unverified_claim"] },
    },
    {
      kind: "outreach_draft", record: { type: "lead", id: "lead_legacy_1" }, assigneeId: "rep_1", title: "LinkedIn note to D. Dsouza", idempotencyKey: "demo:outreach:2",
      payload: { channel: "linkedin", sequenceStep: 1, body: "Hi, following up on my earlier note about finance operations at Delta Retail. Open to a quick chat?", talkingPoints: [], riskFlags: [] },
    },
    {
      kind: "discovery_facts", record: { type: "opportunity", id: "opp_demo_1" }, assigneeId: "rep_1", title: "Discovery call facts: Demo Co 1", idempotencyKey: "demo:discovery:1",
      payload: {
        conversationId: "conv_demo_1", proposedConversion: false,
        summary: "Pat described a 10-day month-end close and frustration with spreadsheets. The CFO sponsors the project; budget was mentioned but not confirmed.",
        actionItems: ["Send case study", "Book follow-up with CFO"],
        fields: [
          { field: "problemStatement", value: "Month-end close takes 10 days", confidence: "high", requiresValidation: false, evidence: [{ quote: "Our close takes about ten working days every month.", speaker: "Pat Buyer1", startSeconds: 312 }] },
          { field: "stakeholders", value: ["CFO", "Financial controller"], confidence: "medium", requiresValidation: false, evidence: [{ quote: "The CFO is driving this, and our controller will run it day to day.", speaker: "Pat Buyer1", startSeconds: 640 }] },
          { field: "budgetSignal", value: "mentioned", confidence: "low", requiresValidation: true, evidence: [{ quote: "We probably have something set aside for next year.", speaker: "Pat Buyer1", startSeconds: 1210 }] },
          { field: "timeline", value: "d30_90", confidence: "medium", requiresValidation: true, evidence: [] },
          { field: "competitorAlternative", value: "Hiring another accountant", confidence: "low", requiresValidation: true, evidence: [{ quote: "The alternative is just hiring another person.", speaker: "Pat Buyer1", startSeconds: 1500 }, { quote: "But that does not scale.", speaker: "Pat Buyer1", startSeconds: 1508 }] },
          { field: "nextStep", value: "Follow-up with CFO", confidence: "high", requiresValidation: false, evidence: [{ quote: "Get our CFO on a call next Tuesday.", speaker: "Pat Buyer1", startSeconds: 1720 }] },
        ],
      },
    },
    {
      kind: "stage_suggestion", record: { type: "opportunity", id: "opp_demo_1" }, assigneeId: "rep_1", title: "Move Demo Co 1 to Qualified Opportunity", idempotencyKey: "demo:stage:1",
      payload: { from: "discovery", to: "qualified_opportunity", evidence: "Problem, stakeholders and next step confirmed on the discovery call." },
    },
    {
      kind: "lead_quality", record: { type: "lead", id: "lead_legacy_1" }, assigneeId: "rep_1", title: "Possible duplicate: Delta Retail", idempotencyKey: "demo:quality:1",
      payload: { reason: "ambiguous_match", input: { company: "Delta Retail", email: "d@delta.example" }, candidates: [{ type: "lead", id: "lead_legacy_1" }, { type: "contact", id: "contact_demo_1" }], detail: "Two existing records share this email domain." },
    },
    {
      kind: "lead_conversion", record: { type: "lead", id: "lead_demo_2" }, assigneeId: "rep_1", title: "Convert Ben Okafor (Birch Logistics)", idempotencyKey: "demo:conversion:1",
      payload: { leadId: "lead_demo_2", dealName: "Birch Logistics - Advisory", meetingId: "conv_demo_2" },
    },
    {
      kind: "handover", record: { type: "opportunity", id: "opp_demo_5" }, assigneeId: "rep_1", title: "Handover: Demo Co 5", idempotencyKey: "demo:handover:1",
      payload: { opportunityId: "opp_demo_5", receivingOwnerId: "", checklist: [{ item: "Signed engagement letter attached", done: true }, { item: "Kick-off date agreed", done: false }, { item: "Delivery lead introduced", done: false }] },
    },
    {
      kind: "send_unknown", record: { type: "lead", id: "lead_demo_3" }, assigneeId: "rep_1", title: "Did the follow-up to Chen Wei send?", idempotencyKey: "demo:sendunknown:1",
      payload: { draftReviewId: "rev_demo_old", attemptId: "send_demo_1", error: "Timeout waiting for provider response" },
    },
    {
      kind: "stale_escalation", record: { type: "opportunity", id: "opp_demo_2" }, assigneeId: "rep_1", title: "Demo Co 2 has gone quiet", idempotencyKey: "demo:stale:1",
      payload: { daysSinceActivity: 12, level: "owner" },
    },
    {
      kind: "stale_escalation", record: { type: "opportunity", id: "opp_demo_3" }, assigneeId: "mgr_1", title: "Demo Co 3 stale for 21 days", idempotencyKey: "demo:stale:2",
      payload: { daysSinceActivity: 21, level: "manager" },
    },
    {
      kind: "stage_suggestion", record: { type: "opportunity", id: "opp_demo_3" }, assigneeId: "mgr_1", title: "Move Demo Co 3 to Negotiation", idempotencyKey: "demo:stage:2",
      payload: { from: "proposal", to: "negotiation", evidence: "Customer asked for redlines on the proposal." },
    },
    {
      kind: "handover", record: { type: "opportunity", id: "opp_demo_5" }, assigneeId: "mgr_1", title: "Handover sign-off: Demo Co 5", idempotencyKey: "demo:handover:2",
      payload: { opportunityId: "opp_demo_5", checklist: [{ item: "Delivery capacity confirmed", done: false }] },
    },
  ];
  for (const it of items) await reviews.create(it);
}

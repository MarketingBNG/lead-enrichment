/**
 * Outreach drafting (§7 outreach.ready, §11). Produces an outreach_draft review item only.
 * Nothing here ever sends a message: sending happens after human approval elsewhere.
 */
import type { Deps } from "../deps.js";
import type { Channel, Lead, NextAction, RecordRef } from "../schemas/canonical.js";
import { OutreachDraftLlmOutput } from "../schemas/llm.js";
import { OutreachDraftPayload, type ReviewItem } from "../schemas/review.js";
import { buildOutreachPrompt, PROMPT_VERSION } from "../adapters/llm/prompts.js";
import { updateLeadAudited, type WriteCtx } from "./writes.js";
import { allocIsOpen, loadAll as loadAllocations, loadConfig as loadAllocConfig } from "./allocation.js";

export type OutreachDeps = Pick<Deps, "crm" | "llm" | "stores" | "config">;

/** Reviews go to the rep Sales OS allocated the lead to (Zoho user id, else email: the ownerKey), else the Zoho owner. Best effort. */
async function allocatedAssignee(deps: OutreachDeps, leadId: string, zohoOwnerId: string | undefined): Promise<string | undefined> {
  try {
    const d = deps as unknown as Deps;
    const a = (await loadAllocations(d))[leadId];
    if (a && allocIsOpen(a)) {
      const rep = (await loadAllocConfig(d)).reps.find((r) => r.key === a.rep);
      // A signed-in rep is matched by Zoho user id (ownerKey), so an email-only rep resolves to their CRM id by email.
      let key = rep?.zohoUserId;
      if (!key && rep?.email) {
        const email = rep.email.trim().toLowerCase();
        key = (await deps.crm.listUsers().catch(() => [])).find((u) => u.active !== false && u.email?.trim().toLowerCase() === email)?.id;
        key ??= email;
      }
      if (key) return key;
    }
  } catch { /* fall back to the Zoho owner */ }
  return zohoOwnerId;
}

export const outreachDraftKey = (leadId: string, step: number, channel: Channel): string => `od:${leadId}:${step}:${channel}`;

/** Sequence step of a task: first_touch = 0, follow_up_* parsed from "Follow-up N/M". null if not a sequence task. */
export function sequenceStepOf(task: Pick<NextAction, "type" | "subject">): number | null {
  if (task.type === "first_touch") return 0;
  if (task.type.startsWith("follow_up_")) {
    const m = /Follow-up (\d+)\//.exec(task.subject);
    return m ? Number(m[1]) : null;
  }
  return null;
}
export const isSequenceTask = (t: Pick<NextAction, "type" | "subject">): boolean => sequenceStepOf(t) !== null;

/** Channel for a sequence step, honouring email opt-out (falls back to the next manual channel). */
export function channelForStep(lead: Pick<Lead, "consent">, step: number, deps: Pick<Deps, "config">, requested?: Channel): Channel {
  const chans = deps.config.sla.followUp.channels;
  const wanted: Channel = requested ?? chans[step] ?? "email";
  if (wanted !== "email" || !lead.consent?.emailOptOut) return wanted;
  const later = [...chans.slice(step + 1), ...chans.slice(0, step)].find((c) => c !== "email");
  return later ?? deps.config.policy.manualChannels.find((c) => c !== "email") ?? "call";
}

export async function draftOutreach(deps: OutreachDeps, lead: Lead, step: number, channel: Channel): Promise<ReviewItem> {
  const key = outreachDraftKey(lead.id, step, channel);
  const users = await deps.crm.listUsers();
  const owner = lead.ownerId ? users.find((u) => u.id === lead.ownerId) : undefined;
  const history = (await deps.crm.recentActivities({ type: "lead", id: lead.id }, 5))
    .map((a) => ({ at: a.timestamp, type: a.channel ? `${a.type}:${a.channel}` : a.type, ...(a.outcome ? { outcome: a.outcome } : {}) }));
  const p = buildOutreachPrompt({
    channel,
    sender: { name: owner?.name ?? deps.config.playbook.senderSignature, company: deps.config.playbook.senderSignature },
    recipient: { name: [lead.firstName, lead.lastName].filter(Boolean).join(" "), ...(lead.title ? { title: lead.title } : {}), company: lead.company },
    facts: { firstName: lead.firstName, company: lead.company, industry: lead.industry, country: lead.country, employeeCount: lead.employeeCount, priority: lead.priority },
    history,
    purpose: step === 0 ? "First touch: ask for a short discovery call" : `Follow-up ${step} in the sequence: polite, short, add one new reason to talk`,
    ...(deps.config.playbook.valueProps[0] ? { valueProposition: deps.config.playbook.valueProps.join("; ") } : {}),
  });
  const out = OutreachDraftLlmOutput.parse(await deps.llm.structured({ task: "outreach_draft", system: p.system, prompt: p.prompt, schema: OutreachDraftLlmOutput }));
  const payload = OutreachDraftPayload.parse({
    channel, sequenceStep: step, body: out.body, talkingPoints: out.talkingPoints,
    ...(out.subject && channel === "email" ? { subject: out.subject } : {}),
    ...(channel === "email" && lead.email ? { toEmail: lead.email } : {}),
  });
  const name = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
  // The rep Sales OS allocated the lead to gets the draft (they cannot see reviews assigned to the Zoho owner).
  const assigneeId = await allocatedAssignee(deps, lead.id, lead.ownerId);
  return deps.stores.reviews.create({
    kind: "outreach_draft",
    record: { type: "lead", id: lead.id },
    ...(assigneeId ? { assigneeId } : {}),
    title: `${channel} draft (step ${step}) for ${name} at ${lead.company}`,
    // riskFlags: see foundation request (not yet on OutreachDraftPayload)
    payload: { ...payload, riskFlags: out.riskFlags, promptVersion: PROMPT_VERSION },
    idempotencyKey: key,
  });
}

/** Mirror the latest open task onto the lead's nextAction fields (no-op if already equal). */
export async function mirrorLeadNextAction(deps: Pick<Deps, "crm" | "stores" | "env">, lead: Lead, ctx: WriteCtx): Promise<Lead> {
  const ref: RecordRef = { type: "lead", id: lead.id };
  const open = (await deps.crm.openTasks(ref)).filter((t) => t.status === "open").sort((a, b) => b.dueAt.localeCompare(a.dueAt))[0];
  if (!open || (lead.nextAction === open.subject && lead.nextActionAt === open.dueAt)) return lead;
  return updateLeadAudited(deps, lead.id, { nextAction: open.subject, nextActionAt: open.dueAt }, ctx, lead);
}

/** First active manager, else any active user (for reviews that need a decider). */
export async function managerId(deps: Pick<Deps, "crm">): Promise<string | undefined> {
  const users = await deps.crm.listUsers();
  return users.find((u) => u.role === "manager" && u.active !== false)?.id ?? users.find((u) => u.active !== false)?.id;
}

export const briefLink = (deps: Pick<Deps, "env">, ref: RecordRef): string => `${deps.env.PUBLIC_BASE_URL}/#/brief/${ref.type}/${ref.id}`;

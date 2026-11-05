# SALES OPERATING SYSTEM

**Developer Specification & Implementation Blueprint**

*Human-in-the-loop Business Development / Sales Workflow*

| Document | Value |
|---|---|
| Version | 1.0 |
| Status | Implementation blueprint |
| Primary CRM | Zoho CRM |
| Lead enrichment | Apollo / Clay |
| Conversation intelligence | Fireflies |
| Operating principle | Automation assists; humans decide |
| Date | 21 Sep 2026 |

> **Purpose**
>
> Define the product, data, automation, human-review, integration, and operational requirements for an end-to-end sales system that moves a lead from enrichment through outreach, discovery, opportunity management, close, and post-sale handover.

*Assumption: provider-specific API names, limits, and event payloads should be implemented through adapters using the current capabilities available in the customer’s plans.*

## 1. Executive Summary

The system is a human-in-the-loop sales operating process. Zoho CRM is the system of record. Apollo and/or Clay supply and enrich lead data. The automation layer prepares outreach, maintains follow-up tasks, and turns conversation data into structured CRM updates. Fireflies captures discovery calls and produces structured meeting intelligence. Salespeople remain accountable for customer interaction, qualification, commercial judgment, and closing decisions.

> **Core design rule**
>
> No important customer-facing decision should happen silently. The system may recommend, draft, score, summarize, or create a task, but the salesperson or manager should review and approve high-impact actions.

### 1.1 End-to-end flow

```text
APOLLO / CLAY
    ↓
LEAD ENRICHMENT
    ↓
ZOHO CRM — CREATE / UPDATE LEAD
    ↓
QUALIFICATION + ASSIGNMENT
    ↓
OUTREACH PREPARATION
    ↓
HUMAN REVIEW
    ↓
EMAIL / LINKEDIN / WHATSAPP / CALL
    ↓
RESPONDED? ── No → FOLLOW-UP CADENCE ──→ Re-engage
    │ Yes
    ↓
CALL PREP → HUMAN DISCOVERY CALL → FIREFLIES
    ↓
TRANSCRIPT / SUMMARY / REQUIREMENTS / OBJECTIONS / ACTION ITEMS
    ↓
ZOHO CRM UPDATE → HUMAN REVIEW
    ↓
QUALIFIED OPPORTUNITY?
    │ Yes
    ↓
DEMO / PROPOSAL / NEGOTIATION
    ↓
WON / LOST
    ↓
WON → HANDOVER → DELIVERY / CUSTOMER SUCCESS → GROWTH
LOST → LOSS REASON → NURTURE / REVISIT
```

## 2. Goals and Non-Goals

### 2.1 Goals

- Create one consistent sales workflow from enriched lead to closed deal.
- Keep Zoho CRM as the authoritative record of lead, contact, activity, and opportunity state.
- Reduce manual research and administrative work for salespeople.
- Give a salesperson a call-ready brief and suggested talking points before outreach or discovery.
- Convert discovery-call content into structured notes, CRM updates, and a clear next action.
- Make every active lead/opportunity have a visible owner and next action date.
- Give managers clear visibility into pipeline health, stage movement, activity, and bottlenecks.
- Preserve human control over customer-facing communication and important qualification/closing decisions.

### 2.2 Non-goals

- Fully autonomous sales communication without human review.
- Replacing Zoho CRM with a separate sales database.
- Creating a second parallel pipeline in Apollo, Clay, or Fireflies.
- Automatically changing high-impact deal stages based only on AI inference without validation.
- Using AI-generated summaries as a substitute for source conversation evidence.

## 3. System Architecture

| Layer | Primary responsibility | System / component |
|---|---|---|
| Source & enrichment | Find accounts/contacts, enrich fields, verify/segment | Apollo / Clay |
| System of record | Lead, contact, account, opportunity, activity, owner, stage, history | Zoho CRM |
| Workflow automation | Triggers, routing, reminders, task creation, synchronization | Integration / orchestration layer |
| Conversation intelligence | Recording, transcript, summary, requirements, objections, action items | Fireflies |
| Human interaction | Outreach, calls, qualification, relationship, negotiation, approval | BD / Sales team |
| Management control | Coaching, QA, escalation, pipeline review, process improvement | Sales manager |
| Analytics | Funnel, conversion, response, SLA, activity, revenue, loss analysis | Zoho reporting / BI layer |

> **Integration principle**
>
> Treat each external platform as an adapter. The core business workflow should use internal event names and canonical data objects so providers can be replaced or changed without rewriting the entire process.

### 3.1 Logical architecture

```text
                         HUMAN SALES MANAGER
                    ─────────────────────────
                    Oversight / QA / Coaching
                              │
                              ▼
APOLLO / CLAY → INTEGRATION LAYER → ZOHO CRM ←→ SALES TEAM
                         │                     │
                         │                     ├─ Outreach
                         │                     ├─ Tasks
                         │                     └─ Opportunities
                         │
                         └──────────────→ FIREFLIES
                                           │
                                           ▼
                              Transcript / Meeting Intelligence
                                           │
                                           ▼
                                      ZOHO CRM
```

## 4. Functional Modules

### 4.1 Lead Sourcing & Enrichment

Accept lead/account inputs from Apollo/Clay; normalize company and contact data; validate required fields; detect duplicates; assign source and enrichment timestamp.

### 4.2 Qualification & Routing

Apply configurable ICP rules; calculate or assign priority; route leads to the correct salesperson; create initial tasks and deadlines.

### 4.3 Outreach Preparation

Generate a concise brief containing company context, contact context, relevant business hypothesis, suggested opener, suggested questions, and draft message(s).

### 4.4 Outreach & Follow-up

Track communication attempts, sequence steps, responses, follow-up dates, and channel usage. Create the next task when an action is due.

### 4.5 Call Preparation

Before a call, show the salesperson a call-ready brief assembled from Zoho data and approved enrichment sources.

### 4.6 Discovery & Fireflies

Capture the call, obtain transcript/summary data, and convert it into structured discovery facts and actions.

### 4.7 Opportunity Management

Move qualified opportunities through discovery, demo/presentation, proposal, negotiation, won/lost, with stage-entry criteria.

### 4.8 Handover & Growth

For won deals, generate handover data for delivery/customer success and preserve commercial context for future expansion.

### 4.9 Management & Analytics

Expose operational dashboards and alerts for stale leads, SLA misses, pipeline gaps, activity anomalies, and conversion metrics.

## 5. Canonical Data Model

The integration layer should map provider-specific records into canonical objects before writing to Zoho CRM. The exact Zoho module/field API identifiers should be configured rather than embedded in business logic.

| Object | Key fields | Notes |
|---|---|---|
| Lead | lead_id, source, company, contact, ICP_fit, priority, owner, status, last_contacted_at, next_action_at | Entry point before qualification / conversion |
| Contact | contact_id, name, title, email, phone, social_refs, consent/communication flags | Person record; avoid duplicates |
| Account | account_id, company, domain, segment, industry, size, owner | Company-level record |
| Opportunity | opportunity_id, account_id, stage, amount, close_target, qualification, next_action_at, owner | Commercial pipeline record |
| Activity | activity_id, type, channel, timestamp, owner, outcome, linked_record | Calls, emails, messages, tasks |
| Conversation | conversation_id, provider_ref, meeting_time, transcript_ref, summary, confidence | Fireflies-derived intelligence |
| Next Action | action_id, type, due_at, owner, status, source, rationale | Explicit action to keep work moving |
| Automation Event | event_id, type, source, object_ref, timestamp, idempotency_key, status | Audit and retry support |

## 6. Lead and Opportunity Lifecycle

### 6.1 Lead statuses

| Status | Entry condition | Exit condition |
|---|---|---|
| New / Enriched | Required enrichment fields present | Qualification completed |
| Qualified | ICP and routing criteria satisfied | Assigned and outreach prepared |
| Assigned | Named salesperson owner exists | First outreach sent / attempted |
| Contacted | At least one outreach attempt logged | Response received or follow-up due |
| Engaged | Prospect has interacted | Discovery scheduled or disqualified |
| Nurture | Not ready / timing issue / no immediate fit | Reactivation trigger occurs |
| Disqualified | Does not meet agreed qualification rules | Manual review only unless criteria change |

### 6.2 Opportunity stages

| Stage | Required evidence | Typical next action |
|---|---|---|
| Discovery | Problem/use case and stakeholders identified | Discovery follow-up / next meeting |
| Qualified Opportunity | Need, fit, path forward, and commercial context understood | Demo / proposal plan |
| Demo / Presentation | Solution has been presented | Objection handling / proposal |
| Proposal | Commercial proposal sent | Review / negotiate |
| Negotiation | Commercial terms actively discussed | Close plan |
| Won | Customer commitment / contract event recorded | Handover |
| Lost | Opportunity closed with reason | Nurture or retrospective |

> **Stage discipline**
>
> A stage change should be tied to evidence, not just elapsed time. Every active stage should have an owner and a next action date.

## 7. Automation & Event Specifications

Use event-driven workflows where supported. Scheduled jobs may be used for stale-record checks, daily reconciliation, and reporting rollups. All write operations should be idempotent.

| Event | Trigger | Automation | Human checkpoint |
|---|---|---|---|
| lead.enriched | New/updated enriched lead | Normalize → dedupe → write to Zoho → score → route | Review exceptions / ambiguous matches |
| lead.assigned | Owner assigned | Create first-task + due date + call-prep context | Salesperson accepts queue |
| outreach.ready | Lead meets outreach criteria | Draft personalized message and talking points | Salesperson reviews/edits/sends |
| outreach.response | Inbound response detected | Update status + create response task + suggest next step | Salesperson decides response |
| followup.due | Next action due | Notify owner; prepare suggested message / call brief | Salesperson executes |
| meeting.scheduled | Discovery meeting exists | Create call-prep packet; verify linked CRM record | Salesperson reviews packet |
| call.completed | Fireflies meeting processed | Fetch/ingest intelligence → extract facts → draft CRM update | Salesperson reviews extracted facts |
| opportunity.stage_candidate | Evidence suggests stage transition | Create recommendation/task rather than silently forcing stage | Salesperson/manager confirms |
| opportunity.won | Won state confirmed | Create handover checklist and delivery handoff record | Human confirms handover complete |
| opportunity.lost | Lost state confirmed | Require lost reason; schedule nurture where appropriate | Human selects/validates loss reason |
| record.stale | No activity beyond configurable SLA | Alert owner/manager; create recovery task | Manager decides escalation |

## 8. Pre-Call Intelligence Brief

The pre-call experience should be designed for a salesperson to understand the lead in under two minutes. Avoid large AI summaries; present only decision-useful context.

| Section | Displayed content | Source priority |
|---|---|---|
| Who | Name, role, company, account owner | Zoho CRM |
| Why now | Relevant company trigger, stated interest, recent interaction | Zoho + approved enrichment |
| Business hypothesis | Possible problem/use case; clearly labeled as hypothesis | AI-generated from source data |
| Conversation history | Last contacts, outcomes, open tasks | Zoho CRM |
| Suggested opener | 1–3 sentence natural opening | AI draft + human review |
| Questions | 3–6 discovery questions aligned to the use case | AI draft + playbook |
| Watch-outs | Known objections, previous no-response pattern, conflicting data | Zoho + Fireflies history |
| Goal | Single desired outcome for the call | Sales playbook / opportunity stage |

> **Example opener**
>
> “Hi John, I noticed ABC has been expanding into X. We work with teams dealing with Y, so I wanted to understand how you are handling that today.” The application should present this as a suggested draft, not a script that must be read verbatim.

## 9. Fireflies / Conversation Intelligence Workflow

1. Associate the meeting with the correct Zoho contact/account/opportunity before or after the call.
2. Receive meeting completion / processing signal from the meeting intelligence provider or poll for completed processing where necessary.
3. Retrieve the transcript and summary artifacts using the provider adapter.
4. Run structured extraction against a fixed discovery schema.
5. Store raw provider references and structured extracted facts separately.
6. Create a proposed CRM update and next-action list.
7. Ask the salesperson to validate critical facts before final write where confidence is low or the field is commercially important.
8. Write approved facts, meeting notes, action items, and next step back to Zoho CRM.
9. Keep an audit trail showing what came from the provider, what was generated, and what was human-approved.

### 9.1 Discovery extraction schema

| Field | Type | Required after discovery? | Example |
|---|---|---|---|
| Problem statement | text | Yes when known | Manual lead qualification is slow |
| Use case | text | Yes when known | Automate research workflow |
| Current process | text | Recommended | Spreadsheets + manual outreach |
| Pain / impact | text | Recommended | High admin time |
| Stakeholders | array | Recommended | User, manager, decision-maker |
| Budget signal | enum/text | Optional | Unknown / mentioned / confirmed |
| Timeline | enum/text | Recommended | Now / \<30d / 30–90d / Later |
| Objections | array | Optional | Price, integration effort |
| Competitor / alternative | text | Optional | Internal process |
| Next step | text | Yes | Demo next week |
| Next action date | datetime | Yes for active record | 2026-09-28T11:00:00+05:30 |
| Confidence | number/enum | Yes for extracted fields | High / Medium / Low |

## 10. Next-Action Engine

The process should never leave an active lead or opportunity without an explicit next action. “No next step” is treated as an exception state, not a normal state.

| Rule | Behavior |
|---|---|
| Active lead + no next action | Create task for owner and alert if not resolved within SLA |
| Next action overdue | Escalate notification according to owner/manager policy |
| No response after configured sequence | Move to nurture or create a reactivation task |
| Discovery completed + active opportunity | Require next action and date before stage can remain active |
| Proposal sent | Create review/follow-up task with owner |
| Won | Create handover checklist and confirm receiving owner |
| Lost | Require loss reason before final close state |

## 11. Human-in-the-Loop Controls

| Checkpoint | System may do | Human owns |
|---|---|---|
| Lead quality | Enrich, dedupe, score, flag ambiguity | Accept/reject questionable records |
| Outreach | Draft and personalize | Approve/edit/send |
| Call prep | Research and suggest questions | Choose approach and lead the conversation |
| Discovery extraction | Transcribe, summarize, extract | Validate commercially important facts |
| Stage movement | Recommend stage based on evidence | Confirm material stage changes |
| Proposal / negotiation | Prepare context and reminders | Pricing, commitments, concessions, close strategy |
| Handover | Generate checklist and summary | Confirm scope, owner, and customer expectations |
| Manager oversight | Surface bottlenecks and anomalies | Coach, escalate, change process rules |

> **Safety rail for customer-facing AI**
>
> Default to “draft, then human send.” Automated outbound sending should require an explicit policy decision, approved templates, and monitoring. High-risk or ambiguous outputs should be blocked for review.

## 12. Integration Requirements

The implementation should use provider adapters and an internal event bus / orchestration layer. Keep provider credentials, webhook handling, field mappings, and retry logic outside the core sales state machine.

| Integration | Inbound | Outbound | Failure handling |
|---|---|---|---|
| Apollo / Clay | Lead/account/contact data, enrichment updates | Optional enrichment requests / status sync | Retry, dedupe, quarantine invalid records |
| Zoho CRM | Record changes, task/activity changes, stage changes | Create/update leads, contacts, accounts, opportunities, activities | Idempotent upsert, rate-limit backoff, dead-letter queue |
| Fireflies | Meeting completion, transcript/summary data | Optional meeting association or metadata | Retry fetch, store provider reference, mark processing state |
| Messaging / channels | Response signals where available | Draft/send via approved channel integration | Do not duplicate sends; log every attempt |

### 12.1 Canonical event envelope

```json
{
  "event_id": "evt_xxx",
  "event_type": "call.completed",
  "occurred_at": "2026-09-21T10:30:00Z",
  "source": "fireflies",
  "object_type": "opportunity",
  "object_id": "zoho_123",
  "idempotency_key": "fireflies_meeting_456",
  "payload_version": "1.0",
  "data": { ... }
}
```

## 13. Security, Privacy, and Access

- Use OAuth/service credentials according to least privilege; never store provider secrets in application source code.
- Encrypt credentials and sensitive CRM/conversation data at rest and in transit.
- Apply role-based access: salesperson, sales manager, operations/admin, integration service.
- Keep transcript access limited to users who need it for sales operations or QA.
- Log every automated CRM write with source, timestamp, workflow version, and actor type (human/system).
- Respect the organization’s communication, recording, retention, consent, and deletion policies for customer conversations.
- Do not expose raw transcripts in dashboards where a structured summary is sufficient.

## 14. Reliability and Observability

| Area | Minimum requirement |
|---|---|
| Idempotency | Every external event that can be retried must have a stable idempotency key. |
| Retries | Use bounded exponential backoff for transient provider/API failures. |
| Dead-letter handling | Unprocessable events go to a reviewable queue with reason and replay capability. |
| Audit trail | Store who/what changed a CRM record and why. |
| Data reconciliation | Run periodic checks for missing owner, stage, next action, duplicate records, and failed syncs. |
| Monitoring | Track event latency, error rate, duplicate rate, stale lead count, and sync backlog. |
| Alerting | Notify operations/engineering only for actionable failures; avoid alert noise. |

## 15. Operational Metrics

| Metric | Definition |
|---|---|
| Enrichment success rate | Percent of sourced leads reaching the required data completeness threshold |
| Assignment SLA | Time from qualified lead creation to salesperson assignment |
| First-touch SLA | Time from assignment to first outreach attempt |
| Response rate | Responses / leads contacted, by channel and segment |
| Connect rate | Successful human conversations / outreach attempts |
| Discovery conversion | Qualified discovery opportunities / connected leads |
| Opportunity conversion | Won opportunities / qualified opportunities |
| Stage aging | Time an active opportunity spends in each stage |
| Next-action coverage | Percent of active records with an explicit next action and date |
| CRM freshness | Percent of active records updated within policy window |
| Call-to-CRM latency | Time from call completion to approved CRM update |
| Automation exception rate | Percent of workflows requiring manual intervention because of system/data failure |

## 16. Recommended Implementation Phases

| Phase | Scope | Exit criteria |
|---|---|---|
| Phase 1 | Zoho data model, lifecycle stages, ownership, next-action rules | CRM pipeline is consistent and auditable |
| Phase 2 | Apollo/Clay ingestion, dedupe, enrichment, routing | Qualified leads arrive in Zoho with owner and source |
| Phase 3 | Outreach prep, templates, follow-up task engine | Salesperson receives call/message briefs and tasks |
| Phase 4 | Fireflies meeting ingestion and discovery extraction | Completed discovery calls produce reviewable CRM updates |
| Phase 5 | Opportunity automation, proposal/close, handover | Won/lost process and downstream handover are standardized |
| Phase 6 | Dashboards, QA, alerts, optimization | Managers can monitor funnel health and process adherence |

## 17. Acceptance Criteria

1. A new enriched lead can enter Zoho CRM without creating a duplicate company/contact when a matching record already exists.
2. Every assigned active lead has a salesperson owner and a next action date.
3. The system can generate a concise, reviewable pre-call brief from CRM and approved enrichment data.
4. Customer-facing outreach is clearly marked as draft until approved by the salesperson, unless a separately approved automation policy exists.
5. A completed Fireflies discovery call can be associated with the correct CRM record and produce a structured discovery output.
6. Commercially important extracted fields support human validation before final CRM write when confidence is low or policy requires review.
7. A salesperson can move an opportunity through discovery, demo/presentation, proposal, negotiation, won/lost with stage-entry evidence.
8. A lost opportunity requires a reason; a won opportunity produces a handover checklist.
9. Failed integration events are retryable, observable, and do not create duplicate CRM records or duplicate customer messages.
10. Managers can see stale records, stage aging, next-action coverage, and funnel conversion in reporting.

## 18. Reference Workflow Logic

```js
function onLeadEnriched(lead) {
  const canonical = normalizeLead(lead);
  const match = findCRMMatch(canonical);
  const record = upsertLead(canonical, match);
  const qualification = qualify(record);

  if (!qualification.isQualified) {
    setStatus(record, "Nurture");
    return;
  }

  const owner = routeOwner(record);
  assignOwner(record, owner);
  createNextAction(record, "Prepare outreach", dueDate());
}

function onMeetingCompleted(meeting) {
  const crmRecord = resolveCRMRecord(meeting);
  const intelligence = ingestFireflies(meeting);
  const extraction = extractDiscovery(intelligence);
  const proposal = buildCRMUpdate(extraction);

  requestHumanReview(crmRecord, proposal);
}

function onHumanApprovedUpdate(approval) {
  applyCRMUpdate(approval);
  ensureNextAction(approval.record);
  emitEvent("crm.updated", approval.record.id);
}
```

## 19. Decisions to Finalize Before Build

- Exact ICP/qualification rules and which are hard gates versus scoring signals.
- Required SLA by stage and channel (first touch, follow-up, discovery follow-up, proposal follow-up).
- Which customer-facing channels are connected to the system and which remain manual.
- Which outreach actions can be automated and which always require human approval.
- Definition of “qualified opportunity” and mandatory stage-entry evidence.
- Fireflies transcript retention period and access policy.
- Zoho field/module mapping and ownership model.
- Escalation rules for stale leads, stalled opportunities, and high-value deals.

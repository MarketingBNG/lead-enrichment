# Sales OS — Implementation Plan

Source spec: [Sales_Operating_System_Developer_Specification.md](Sales_Operating_System_Developer_Specification.md)

## Context

The project folder (`C:\Users\Kirti Arora\Desktop\Office\Lead-Enrichment`) contains only `Sales_Operating_System_Developer_Specification.docx`. That file is a v1.0 developer spec (21 Sep 2026) for a human-in-the-loop sales operating system. In it, Zoho CRM is the system of record, Apollo and Clay enrich leads, and Fireflies captures discovery calls. Automation drafts, scores, summarizes and creates tasks, and humans approve anything that matters.

The user asked for two things before any build starts:
1. A Markdown copy of the spec.
2. A full implementation plan.

No application code is written in this step. The build starts only after the user reviews `IMPLEMENTATION_PLAN.md`.

**Decisions already made by the user:**
- **Build:** a TypeScript service plus native Zoho rules.
- **Approvals:** a separate review console.
- **Lifecycle:** canonical statuses and stages, applied to new leads first; legacy records are remapped later.
- **Lead sources:** both Apollo and Clay at launch.

**Read-only findings from the live Zoho org.** Zoho One Enterprise.
- **Leads.** Lead_Status has many legacy values; only a handful are actively used.
- **Deals.** The Stage field mixes sales stages with post-sale delivery stages (Project In Progress, Project Completed, Deal Complete).
- **Existing fields we can reuse:**
  - Deals: `Reason_For_Loss__s`, `Open_Deal_Sub_Status`, `Qualified_Deal_Sub_Status`, `EL_Signed`, `Projects_Created`, `Source_Match`, `Origin_Lead_ID`, `Acquisition_Channel` (which already includes Outbound-Email and Outbound-LinkedIn), `Pipeline` (one value, "Sales Pipline").
  - Leads: `Lead_Lost_Reason`, `LinkedIn_Profile_Url`, `Lead_Segment`, `Buying_Timeline`, `Rotation_Index` (a sign of an existing round-robin automation), `Enrich_Status__s`, `Last_Enriched_Time__s`.
- **Modules.** There is no review or queue custom module today. Blueprint, approvals, webhooks, Deluge functions, sandbox and multi-pipelines are all included in the edition.

## B1. Architecture

```text
Apollo (pull) ─┐                       ┌─> Zoho CRM (system of record: Leads, Contacts, Accounts, Deals,
Clay (push) ───┼─> sales-os-service ───┤        Tasks, Events, Notes; Blueprint and validation rules)
Fireflies ─────┘   (TypeScript)        └─> Claude API (drafts, briefs, discovery extraction)
   webhooks/poll      │  ▲
                      ▼  │ approve, edit, reject
                  Postgres ─── Review Console (React; Zoho OAuth sign-in)
```

**Components:**

- **`service/`.** Node 22, TypeScript, Fastify. It contains:
  - webhook ingress
  - provider adapters
  - an event bus with workers (pg-boss on Postgres, so no Redis is needed)
  - scheduled jobs
  - the review API

  Business logic in `core/` never imports provider code (§3, integration principle).
- **Postgres 16.** It holds operational state only:
  - `events`: the canonical envelope from §12.1
  - `idempotency_keys`: a unique constraint
  - `jobs`
  - `dead_letters`
  - `audit_log`
  - `review_items`
  - `conversations`: provider refs and extracted facts with evidence spans
  - `drafts`

  Business state lives only in Zoho, so there is no parallel pipeline (§2.2).
- **`console/`.** React, Vite and TypeScript, served by the service. Users sign in with Zoho Accounts OAuth, and the service maps each one to a CRM user and a role: salesperson, manager or ops-admin. Zoho records get a custom button labelled "Open in Sales OS" that deep-links to the console.
- **Native Zoho, configured rather than coded:**
  - picklist values and custom fields
  - a Deals Blueprint scoped to `Sales_OS_Managed = true`, enforcing stage-entry evidence and a mandatory `Reason_For_Loss__s` at Lost
  - validation rules
  - workflow-rule webhooks to the service
  - custom views and dashboards
- **`config/`**, versioned in git:
  - `zoho-mapping.yaml`: canonical objects mapped to Zoho modules and field API names. Field names never appear in code (§5).
  - `icp-rules.yaml`
  - `routing.yaml`
  - `sla.yaml`
  - `next-action-rules.yaml`
  - `playbook/`: question banks and the call goal for each stage
  - `prompts/`: versioned
- **Repository layout:**
  - `service/src/{core,adapters/{zoho,apollo,clay,fireflies,llm,messaging},handlers,jobs,http,db/migrations}`
  - `schemas/`: zod schemas for the canonical objects, the event envelope and the discovery schema
  - `console/`
  - `config/`
  - `docs/`
- **Deployment.** Plain Node.js processes (no Docker). The hosting target is Coolify, which is configured for this user but did not connect in this session, so this needs confirming. There will be a staging environment pointed at a Zoho **sandbox** and a production environment.

## B2. Canonical objects mapped to Zoho

| Canonical (§5) | Zoho home | Notes |
|---|---|---|
| Lead | Leads | Add values to `Lead_Status`; new fields listed below |
| Contact | Contacts | Pre-conversion person data lives on the Lead |
| Account | Accounts | Dedupe key is the normalized `Domain` |
| Opportunity | Deals | `Closing_Date` is close_target; the existing pipeline is extended |
| Activity | Tasks / Calls / Events / Notes | Emails are logged through the Zoho send-mail path |
| Conversation | New custom module `Conversations`, linked to Deal and Contact | Holds the summary, provider_ref, meeting_time and confidence. The raw transcript stays in Fireflies and is stored as a reference only. |
| Next Action | Zoho Task, mirrored to `Next_Action` and `Next_Action_At` on the Lead or Deal | The mirror fields make coverage reportable |
| Automation Event / Audit | Postgres only | Shown in the console's ops view |

**Picklist additions:**
- **Lead_Status.** Add New / Enriched, Assigned, Engaged, Nurture and Disqualified. The existing Qualified and Contacted values are reused.
- **Deal Stage.** Add Discovery, Demo / Presentation, Proposal and Negotiation. Reuse Qualified Deal as Qualified Opportunity, Commercials Accepted as Won and Deal Lost as Lost. Won is followed by the existing delivery stages (Project In Progress → Project Completed → Deal Complete), which become the handover destination. Final names are confirmed under decision D9.

**New fields:**
- **Leads:**
  - `Sales_OS_Managed` (bool)
  - `ICP_Fit` (score)
  - `Priority` (P1–P3)
  - `Enrichment_Source` (Apollo/Clay)
  - `Source_Record_Id`
  - `Enriched_At`
  - `Last_Contacted_At`
  - `Next_Action`
  - `Next_Action_At`
  - `Disqualification_Reason`
  - `Nurture_Reason`
- **Deals:**
  - `Sales_OS_Managed`
  - `Next_Action`
  - `Next_Action_At`
  - `Stage_Evidence`
  - the §9.1 discovery fields: Problem, Use case, Current process, Pain/impact, Stakeholders, `Budget_Signal` (Unknown/Mentioned/Confirmed), `Timeline` (Now/\<30d/30–90d/Later), `Objections` (multi), Competitor/alternative, `Discovery_Confidence`
  - `Handover_Status`
  - `Handover_Owner`
- **Contacts and Accounts:**
  - `Source_Record_Id`
  - `Enrichment_Source`
  - `WhatsApp_Consent` (Contacts)
  - Segment and size (Accounts)

**Lead to Deal conversion (§6.1 → §6.2 boundary)**

Conversion is always confirmed by a human (default for D14):
- When a discovery meeting is scheduled for a record that is still a Lead (`meeting.scheduled`), the console offers a review item: **Convert to Account, Contact and Deal**.
- The same item is offered when a rep marks the Lead Engaged with discovery booked.
- When the rep approves, the service calls the Zoho lead-conversion API. That creates the Deal at **Discovery**.

The lead-conversion field mapping is set in Zoho Setup during Phase 1:
- `Sales_OS_Managed`, `Source_Record_Id` and `Enrichment_Source` are carried from the Lead to the Deal and the Contact.
- The Next_Action fields are carried to the Deal.
- Without this mapping, a converted Deal loses the flag, and the Blueprint scoped to that flag never applies to it.

**Legacy-record collision policy for `lead.enriched` (default for D13)**

Dedupe checks Leads (including converted ones), Contacts and Accounts. When there is a match:
- **The record already has an owner.** Never re-route it, and never change its status.
- **Field values.** Fill blank fields only. Never overwrite a value that a human entered.
- **The match is a legacy record** (not `Sales_OS_Managed`). Create a Lead-quality review item, "Adopt into Sales OS?", assigned to the existing owner. The record is flagged only if that owner approves.
- **The match is a Contact on an Account with an open Deal.** Don't create a Lead. Create a review item for the Account owner instead.

## B3. Event handlers (§7)

Each event has one handler. Every handler is idempotent and ends by calling `ensureNextAction()`.

| Event | Trigger | Idempotency key | Automation | Human checkpoint (console queue) |
|---|---|---|---|---|
| lead.enriched | Clay pushes to `POST /webhooks/clay`; an Apollo poll job reads saved searches or lists | `clay:{table}:{row}:{hash}` / `apollo:{person_id}:{updated_at}` | Normalize → validate required fields → dedupe (Account by domain; Lead/Contact by email, then LinkedIn URL, then name + domain) → apply the B2 collision policy → upsert, filling blanks only on matches → ICP score → route new records only, or set Nurture or Disqualified | **Lead quality**: ambiguous matches, invalid records and "Adopt into Sales OS?" items are quarantined |
| lead.assigned | After routing, or a Zoho owner-change webhook | `lead:{id}:owner:{owner}` | Create a "Prepare outreach" Task due per SLA; set the Next_Action fields; build the brief | **My queue**: rep accepts |
| outreach.ready | Brief ready and outreach criteria met | `outreach:{lead}:{step}` | Claude drafts the message for each channel plus talking points; status = DRAFT | **Outreach drafts**: approve, edit or reject. Email goes out through the Zoho send-mail path only after approval. LinkedIn, WhatsApp and calls are copied out and then "mark sent", which logs an Activity. |
| outreach.response | Zoho incoming-email workflow (verify), "mark replied" in the console, or an Apollo reply signal | `resp:{channel}:{msg_id}` | Status → Engaged; create a response Task; suggest the next step | Rep decides the reply |
| followup.due | Job every 15 minutes on `Next_Action_At ≤ now` | `fu:{task}:{due_at}` | Notify the owner; prepare a suggested message or call brief | Rep executes |
| meeting.scheduled | Zoho Events create webhook | `mtg:{event_id}` | Resolve the CRM record from attendee emails; build the §8 call-prep packet; flag it if unlinked. If the record is still a Lead, propose conversion (B2). | Rep reviews the packet and confirms or skips conversion |
| call.completed | Fireflies "transcription complete" webhook, with a poll fallback (verify) | `fireflies:{meeting_id}` | Fetch transcript and summary refs → match to a Contact and open Deal, or to a Lead → Claude extracts against the §9.1 zod schema, with evidence quotes and timestamps → build the proposed CRM update and next actions. If the match is still a Lead, the proposal includes "convert and create the Deal at Discovery", and the facts are written to the new Deal. | **Discovery facts**: low-confidence or commercially critical fields must be validated |
| opportunity.stage_candidate | Extraction or activity evidence | `stg:{deal}:{to}:{evidence_hash}` | Create a recommendation and a Task. The stage is never set silently. | **Stage suggestions**: rep or manager confirms, and the console performs the Blueprint transition |
| opportunity.won | Zoho webhook on entering Won | `won:{deal}` | Create the handover checklist: Tasks for the receiving owner, tied to `EL_Signed`, payment and `Projects_Created`. The Deal is **not** moved automatically. | **Handover**: a human confirms the scope, the receiving owner and that the handover is complete. Only then does the console move the Deal to Project In Progress. |
| opportunity.lost | Zoho webhook on entering Lost (Blueprint requires the reason) | `lost:{deal}` | If the reason is eligible, schedule a nurture or reactivation Task | Human validates the reason |
| record.stale | Daily job, plus an hourly job for high-value deals | `stale:{obj}:{id}:{date}` | Alert the owner and manager; create a recovery Task | **Manager view**: decide escalation |

Internal events: `review.approved`, `review.rejected` and `crm.updated`, emitted after every approved write (the §18 logic).

## B4. Core engines

- **Qualification and routing (§4.2).** `icp-rules.yaml` holds hard gates, weighted scoring signals and priority thresholds. Routing works by segment, territory and capacity, with round-robin. Phase 0 audits the existing `Rotation_Index` automation, which is then either reused or retired, so that two routers never run at once.
- **Next-action engine (§10).** The rules live in config. Invariants are checked at three points:
  - at the end of every handler
  - on Zoho record-edit webhooks
  - in the nightly reconciliation

  "No next action" on an active record is an exception: the engine creates a Task, and escalates it if the SLA is breached. A Zoho validation rule is the native backstop: active stage on a Sales_OS_Managed record ⇒ `Next_Action_At` is required.
- **AI layer (§8, §9, §11):**
  - The adapter is `adapters/llm` on the Claude API. Model IDs are configurable; confirm the current IDs and pricing with the claude-api skill at build time.
  - Every output is validated against a zod schema and labelled as generated. The business hypothesis is shown with a "Hypothesis" label.
  - Inputs are limited to Zoho data and approved enrichment fields.
  - Every extracted fact stores its transcript evidence span, because summaries are not a substitute for evidence (§2.2).
  - Briefs follow the eight sections in §8, with a length cap (a read of two minutes or less).
  - Customer-facing text is always "draft, then human send" (§11 safety rail).

## B5. Review console

- **Queues:** My Queue (next actions), Outreach drafts, Discovery facts, Stage suggestions, Lead-quality exceptions, Handover, Stale/Overdue (manager), Dead-letter queue (ops only, with Replay).
- **Each item shows:**
  - the source evidence
  - the generated content
  - editable fields
  - Approve / Edit / Reject

  An approval writes to Zoho through the service and is recorded in the audit log with actor type human.
- **Pre-call brief page.** Reached from the "Open in Sales OS" button in Zoho.
- **Access.** RBAC on every route. Transcript access is limited by role (§13), and dashboards show summaries, never raw transcripts.

## B6. Reliability, observability and security (§13, §14)

**Reliability and observability:**
- **Idempotency.** A unique key per external event. Upserts use Zoho duplicate-check fields.
- **Customer-message sends.** Email sending is not naturally idempotent, so each send is handled like this:
  - The send is keyed on the review-item id, which is the approval.
  - A `send_attempts` row is written *before* the provider call.
  - Once a send is marked done, it never goes again.
  - If the outcome is unknown (a timeout or a 5xx after the request left), there is **no automatic retry**. The item goes back to the rep with the status "confirm whether it sent".
- **Retries.** pg-boss with bounded exponential backoff (5 attempts, 30 s up to about 1 h). After that, the event goes to `dead_letters` with a reason and can be replayed from the console.
- **Zoho rate limits.** A per-org token bucket, with backoff on HTTP 429.
- **Audit log.** Every CRM write records the record, the fields, before and after values, source, workflow version, actor type (human or system), actor id and reason.
- **Nightly reconciliation.** Checks for missing owner, missing stage, missing next action, duplicates and failed syncs.
- **Metrics.** Event latency, error rate, duplicate rate, stale count and backlog, exposed at `/metrics` and on an ops page.
- **Alerts.** Sent only for actionable failures, by email or Cliq: dead-letter growth, provider auth failure, and a backlog above threshold.

**Security:**
- Secrets live in environment or Coolify secrets, never in the repo.
- OAuth scopes follow least privilege.
- Data is protected with TLS in transit, and encryption at rest for tokens and sensitive data.
- Webhooks are verified with a shared-secret or signature check for Clay, Fireflies and Zoho.
- Retention and deletion policy is held in config.

## B7. Phases (§16, plus Phase 0)

| Phase | Scope | Exit criteria | Blocked by |
|---|---|---|---|
| 0 Foundations | Repo, CI (lint, typecheck, Vitest), Postgres migrations, Zoho OAuth client and **sandbox**, config skeleton, audit of existing Zoho workflows, assignment rules, blueprints and functions, §19 decisions workshop | Staging deploy is live; sandbox is connected; existing automations are inventoried | D11, D12 |
| 1 Zoho data model and lifecycle | Picklist values and fields from B2, the `Conversations` module, **lead-conversion field mapping** (carrying `Sales_OS_Managed`, the source fields and the next-action fields), the human-confirmed convert action, Deals Blueprint (evidence fields, mandatory loss reason), validation rules, `zoho-mapping.yaml`, canonical schemas, audit log, console skeleton with Zoho sign-in | CRM pipeline is consistent and auditable; a test Lead converts into a Blueprint-governed Deal at Discovery | D5, D7, D9, D14 |
| 2 Ingestion | Apollo adapter (pull), Clay adapter (push), normalize, dedupe and quarantine, legacy-collision policy, ICP scoring, routing, `lead.enriched` and `lead.assigned`, Lead-quality queue | Qualified leads arrive with an owner and a source, with no duplicates and no reassignment of owned legacy records (AC1, AC2) | D1, D10, D13 |
| 3 Outreach and follow-up | Brief generator, drafts, `outreach.ready`, `outreach.response` and `followup.due`, cadence config, approved email send, manual-channel logging, My Queue | Reps receive briefs and tasks, and all outreach is draft until approved (AC3, AC4) | D2, D3, D4 |
| 4 Fireflies | Adapter (webhook and poll), record matching, extraction with evidence, Discovery-facts review, write-back to Deal and `Conversations`, provenance audit | A completed discovery call produces a reviewable, correctly linked CRM update (AC5, AC6) | D6 |
| 5 Opportunity and handover | `stage_candidate`, `won` and `lost`, Blueprint transitions from the console, handover checklist into the delivery stages, nurture scheduling | Won and lost are standardized (AC7, AC8) | D5 |
| 6 Dashboards, QA, alerts, legacy remap | Zoho dashboards for the 12 §15 metrics, `record.stale` and escalation, ops page and alerting, remap of active legacy Leads and Deals using the table below | Managers can monitor funnel health (AC9 is hardened here and built from Phase 0; AC10) | D2, D8 |

**Draft legacy remap.** This runs in Phase 6 and must be confirmed with the user first. It only touches records that have activity in the last N days. Dead or lost history stays untouched unless a decision says otherwise.

| Legacy value (count) | Canonical value |
|---|---|
| Untouched Lead, (none) | New / Enriched, or Assigned if it has an owner |
| Follow-up, Contacted | Contacted |
| Not Reachable | Contacted, moving to Nurture once the sequence is exhausted |
| Semi-Qualified Lead | Engaged |
| Qualified | Qualified |
| Lead Lost | Nurture if `Lead_Lost_Reason` is On Hold or Delay; otherwise Disqualified |
| Dead Lead, Looking For Job | Disqualified, with the reason preserved |
| Deals: Open Deal Flow | Set by `Open_Deal_Sub_Status`: Negotiation Pending → Negotiation; Second Proposal Required → Proposal; anything else → Discovery |
| Deals: Qualified Deal, Commercials Accepted, Deal Lost, and the delivery stages | Unchanged, because they map one to one |

## B8. Acceptance-criteria traceability (§17)

| AC | Phase | Component | Test |
|---|---|---|---|
| 1 No duplicate on enriched lead | 2 | dedupe, upsert and collision policy | Replay the same Apollo or Clay record, plus a variant with the same domain or email → exactly one Account, Contact or Lead. A match on a legacy owned Lead keeps the same owner and status. A Contact on an Account with an open Deal produces no new Lead. |
| 2 Owner and next-action date | 1–2 | routing and next-action engine | Reconciliation query returns 0 active assigned leads without an owner or `Next_Action_At` |
| 3 Pre-call brief | 3 | brief generator | Snapshot test: the 8 §8 sections are present, within the length cap, and the hypothesis is labelled |
| 4 Draft until approved | 3 | outreach and console | Nothing is sent without `review.approved`; the send path asserts an approval id |
| 5 Fireflies → correct record | 4 | Fireflies adapter and matcher | A fixture meeting links to the right Contact and Deal; an unmatched meeting goes to the review queue |
| 6 Validation before write | 4 | extraction review | A low-confidence or critical field blocks the write until it is approved |
| 7 Stage movement with evidence | 1, 5 | Blueprint and stage_candidate | A Blueprint transition fails without the evidence fields, in the sandbox |
| 8 Lost needs a reason; won gets a handover | 5 | Blueprint, won and lost | Lost is blocked without `Reason_For_Loss__s`; won creates the checklist Tasks |
| 9 Retryable, with no duplicate records or messages | 0–6 | idempotency, dead-letter queue and send ledger | A double-delivered webhook leaves one write. A forced failure lands in the dead-letter queue and replays once. A send job retried after a timeout delivers exactly one email; an unknown outcome goes back to the rep. |
| 10 Manager visibility | 6 | dashboards | The dashboard shows stale records, stage aging, next-action coverage and conversion against seeded data |

**Testing stack.** Vitest unit tests on `core/`. Adapter contract tests use recorded fixtures with msw. Integration tests run against Postgres in a container and the **Zoho sandbox**. A scripted end-to-end scenario covers each acceptance criterion.

## B9. Open decisions (§19 plus findings)

Each decision has a placeholder default, which is used until it is confirmed.

| ID | Decision | Default until confirmed | Blocks |
|---|---|---|---|
| D1 | ICP hard gates vs scoring signals | Gates: valid email or domain, target geography (US/India), not a competitor or job-seeker. Signals: size, industry, US–India cross-border presence, seniority. | P2 |
| D2 | SLAs by stage and channel | First touch within 1 business day; follow-up every 3 business days, 4 steps; discovery follow-up within 24 h; proposal follow-up at 3 days; stale = 7 days (lead) or 14 days (deal) | P3, P6 |
| D3 | Connected channels | Email through Zoho. LinkedIn, WhatsApp and calls are manual and logged. | P3 |
| D4 | Automated vs human-approved outreach | Everything is human-approved | P3 |
| D5 | Qualified-opportunity definition and stage evidence | The §6.2 "required evidence" column becomes mandatory Blueprint fields | P1, P5 |
| D6 | Fireflies retention and access | Store references and extracted facts only; transcripts visible to the owner and managers; extracted data kept 12 months | P4 |
| D7 | Zoho field and module mapping, and ownership model | As in B2 | P1 |
| D8 | Escalation rules | Overdue 24 h → owner; 72 h → manager; high-value deals escalate sooner | P6 |
| D9 | Final Deal stage names | Reuse Qualified Deal, Commercials Accepted and Deal Lost; add four new stages | P1 |
| D10 | Existing `Rotation_Index` round-robin | Audit it in P0, then reuse it or retire it | P2 |
| D11 | Hosting | Node.js on Coolify (no Docker), with staging and production | P0 |
| D12 | Zoho data center and API domain | Confirm in P0 | P0 |
| D13 | Policy when enriched data matches an existing legacy Lead, Contact or Account | The B2 collision policy: no re-route, no status change, fill blanks only, owner opts in | P2 |
| D14 | Trigger for Lead to Deal conversion | Human-confirmed at `meeting.scheduled`, or when a Lead is marked Engaged; the Deal is created at Discovery | P1, P4 |

## B10. Verify against current provider docs, not memory (per the spec's assumption note)

- **Apollo:** search and enrich endpoints, rate limits, and credit consumption.
- **Clay:** push mechanism and auth header.
- **Fireflies:** webhook event, signature, and the transcript query.
- **Zoho:** API version, Blueprint transition API, webhook and notification mechanics, the incoming-email workflow trigger, send-mail logging, and API limits for the edition.
- **Zoho lead conversion:** the conversion API, whether custom fields carry over through the conversion mapping, and whether Blueprint criteria on `Sales_OS_Managed` apply to a Deal created by conversion.

---


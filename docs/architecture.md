# Sales OS architecture

## Components

```text
Apollo (pull) ─┐                       ┌─> Zoho CRM (system of record; Blueprint, validation, workflows)
Clay (push) ───┼─> sales-os service ───┤
Fireflies ─────┘   (Node, TypeScript)  └─> Claude API (drafts, briefs, discovery extraction)
                      │  ▲
                      ▼  │ approve / edit / reject
                  Postgres ─── Review console (React, served by the service, Zoho sign-in)
```

| Component | Path | Responsibility |
|---|---|---|
| Schemas | `service/src/schemas` | zod canonical objects (§5), event envelope (§12.1), discovery schema (§9.1), review items, briefs |
| Ports | `service/src/ports` | Interfaces: `CrmPort`, `ApolloPort`, `MeetingIntelPort`, `LlmPort`, `Notifier`, stores, `EventBus`, `Clock` |
| Core | `service/src/core` | Business logic: dedupe, ICP scoring, routing, next-action engine, stage evidence. No provider imports (§3). |
| Handlers | `service/src/handlers` | One idempotent handler per §7 event; each ends by calling `ensureNextAction()` |
| Adapters | `service/src/adapters` | Zoho, Apollo, Clay, Fireflies, the Claude API and notifications, plus a fake of each for dev and tests |
| Store | `service/src/store` | `memory` (dev, tests) or `postgres` (pg plus pg-boss queue) |
| Jobs | `service/src/jobs` | Apollo poll, follow-ups (every 15 min), stale checks (daily, plus hourly for high-value deals), nightly reconciliation |
| HTTP | `service/src/http` | Webhooks, the review API ([api-contract.md](api-contract.md)), auth, `/healthz`, `/metrics`, the console's static files |
| Console | `console/` | Queues, the pre-call brief page, manager and ops views |
| Config | `config/*.yaml` | Every business rule and every Zoho identifier (§5, §19) |
| Zoho setup | `zoho-setup/`, [zoho-setup.md](zoho-setup.md) | Fields, picklists, the Conversations module, Blueprint, rules |

The dependency direction is `http/jobs → handlers → core → ports ← adapters`. They are wired in `service/src/deps.ts`, and the clock is injected so tests are deterministic.

## Data split

| Where | What |
|---|---|
| **Zoho CRM** (system of record, §2.2) | Leads, Contacts, Accounts, Deals, Tasks, Events, Notes, Calls, and Conversations (summary plus provider reference). Status, stage, owner, next action and discovery facts all live here. |
| **Postgres** (operational state only) | events, idempotency keys, the jobs queue (pg-boss), dead letters, the audit log, review items, drafts, the send ledger, conversation references and extracted facts with evidence spans |
| **Fireflies** | Raw transcripts (not copied, D6) |
| **Never** | A parallel pipeline or business state outside Zoho |

## Lead mirror (Leads page speed)

The Leads page used to read leads live from Zoho (about 0.5 s per 200 leads) and filter them in the app, so tab counts over 10,000 leads took 15 to 20 s. Now a **read-only copy** of the Zoho leads lives in Postgres (table `zoho_leads`, migration `1_lead_mirror`): the lead as the Zoho adapter returned it (`data` jsonb) plus indexed columns (created, modified, raw status, owner, converted, a lowercased search text). Zoho is only ever read.

- **Sync** (`leadMirrorSync`, `service/src/services/lead-mirror.ts`, every minute and once at start, so a new Zoho lead shows within about a minute): the first run loads every lead oldest first, in time windows (resumable after a restart). After that it reads only leads modified since the newest Zoho `Modified_Time` already copied (minus a 5-minute overlap). Pages overlap by 10% so a lead that moves while a window is read is read twice instead of skipped. A full pass re-reads every lead about an hour after the first load, then once a day (`reconcileHours`); a failed pass is retried after `reconcileRetryMinutes` (60), not every tick. A copy the pass did not see is only a candidate: Zoho is asked for it by id, and it is removed only when Zoho no longer returns it (never more than 20% of the copy in one pass). Upserts are idempotent and an older read never overwrites a newer one, so two instances are safe. Leads deleted in Zoho can stay listed until the next full pass. If more leads than one window share one second, the copy is flagged `incomplete` and the page reads Zoho live until a full pass can read everything. State (first load done, last sync, cursor) is in `kv` under `leadMirror:state`.
- **Reads:** `GET /api/leads` (list, filters, `counts=1`) uses the copy once the first load is complete and the last sync is under `maxStaleMinutes` (10) old; before that, or when `enrichment.leadMirror.enabled` is false, it reads Zoho live as before. Local overlay patches are applied on read (the copy keeps Zoho's own values; the patch list is cached for 5 s and dropped on every local write). Counts cover every matching lead (no 10,000 cap) on slim rows: research and enrichment payloads are not loaded, and the lead description only when a service or source filter is on. The follow-up filter still needs one Zoho Calls read per 50 leads, so it stays capped at 10,000 leads. `GET /api/leads/:id` still reads Zoho live.
- **Search** matches like Zoho's COQL `like %term%`: case-insensitive, inside last name, first name, company or email (not across two fields); `%` and `_` are treated as spaces.
- Config: `enrichment.leadMirror` (`enabled`, `pageSize`, `windowPages`, `overlapMinutes`, `reconcileHours`, `reconcileRetryMinutes`, `maxStaleMinutes`, `maxDeleteShare`). Deploy order: run the migration first (`node dist/store/postgres/migrate.js`).

## Event flow (§7)

Every event follows the same path:
- It is wrapped in the §12.1 envelope and deduplicated on its idempotency key.
- It is processed by its handler, retried up to 5 times, then sent to the dead-letter queue.
- Every CRM write is audited.

| Event | Ingress | Handler outline | Human checkpoint |
|---|---|---|---|
| `lead.enriched` | `POST /webhooks/clay`; Apollo poll job | Normalize → validate → dedupe (Account by domain; Lead/Contact by email, then LinkedIn URL, then name + domain) → collision policy (D13: fill blanks, never re-route an owned record) → upsert → ICP score → route new records, or set Nurture or Disqualified | Lead quality queue |
| `lead.assigned` | after routing; `/webhooks/zoho/owner-changed` | "Prepare outreach" Task per SLA, Next_Action fields, brief | My Queue |
| `outreach.ready` | brief ready | Claude drafts for each channel; status DRAFT | Outreach drafts. Email is sent only after approval; manual channels use "mark sent" |
| `outreach.response` | `/webhooks/zoho/email-received`; console "mark replied" | Status → Engaged, response Task, suggested next step | Rep replies |
| `followup.due` | 15-minute job | Notify the owner, suggest a message or call brief | Rep executes |
| `meeting.scheduled` | `/webhooks/zoho/meeting-created` | Resolve the record from attendees, build the §8 packet, propose conversion if it is still a Lead (D14) | Rep confirms or skips the conversion |
| `call.completed` | `POST /webhooks/fireflies`, plus a poll | Fetch refs → match the record → Claude extracts against the §9.1 schema with evidence → proposed update | Discovery facts queue |
| `opportunity.stage_candidate` | extraction or activity | Recommendation and Task. **Never** a silent stage change. | Stage suggestions. The console runs the Blueprint transition. |
| `opportunity.won` | `/webhooks/zoho/stage-changed` | Handover checklist Tasks. The Deal is not moved. | Handover. A human confirms, then the Deal moves to Project In Progress. |
| `opportunity.lost` | `/webhooks/zoho/stage-changed` | Schedule nurture if the reason is eligible | Validate the reason |
| `record.stale` | daily and hourly jobs | Alert the owner and manager, create a recovery Task | Manager view |

Internal events: `review.approved`, `review.rejected` and `crm.updated`, emitted after every approved write (§18).

## Safety rails

- **Customer-facing text is always a draft** (§11). `policy.autoSendEnabled` is false. The send path requires an approval id, and an unknown outcome is never retried automatically.
- **Stage changes need a human** (§6.2). The Blueprint requires evidence, and Lost requires `Reason_For_Loss__s`.
- **Every CRM write is audited** (§13). The audit records before and after values, the actor type, the workflow version and the reason.
- **Idempotency everywhere** (§14), plus Zoho duplicate-check fields.
- **Zoho identifiers come only from config** (§5).

## Mapping to spec sections

| Spec | Where |
|---|---|
| §3 Architecture | Ports and adapters; this document |
| §4.1–4.2 Sourcing, qualification and routing | `core` dedupe, ICP and routing; `config/icp-rules.yaml`, `config/routing.yaml` |
| §4.3–4.4 and §11 Outreach | Outreach handlers, drafts, the send ledger, the console's Outreach queue |
| §4.5 and §8 Pre-call brief | Brief generator; `/api/briefs` |
| §4.6 and §9 Fireflies | Fireflies adapter, matcher, extraction, Discovery facts queue, the Conversations module |
| §4.7, §6.2 Opportunities | stage_candidate, the Blueprint ([zoho-setup.md](zoho-setup.md) §5) |
| §4.8 Handover | `opportunity.won`, `policy.handoverChecklist` |
| §4.9 and §15 Metrics | Manager overview, `/metrics`, Zoho dashboards (Phase 6) |
| §5 Data model | `schemas/canonical.ts`, `config/zoho-mapping.yaml` |
| §6.1 Lead statuses | `leadStatusValues`, legacy read map |
| §7 Events | `handlers/`; the table above |
| §10 Next-action engine | `core` next-action, the validation-rule backstop, reconciliation |
| §12 Integrations | `adapters/`, the envelope in `schemas/events.ts` |
| §13 Security | Webhook secrets, RBAC, least-privilege OAuth, audit log |
| §14 Reliability | pg-boss retries, DLQ, idempotency keys, send ledger ([runbook.md](runbook.md)) |
| §16 Phases | IMPLEMENTATION_PLAN.md B7 |
| §17 Acceptance criteria | IMPLEMENTATION_PLAN.md B8; `service/test/` |
| §19 Decisions | D1–D14 placeholders in `config/*.yaml` |

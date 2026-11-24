# Sales OS — HTTP API contract

The service exposes this API, and the review console (Next.js) consumes it through its server-side proxy at `/sapi/*`, which forwards to `/api/*`. Responses are JSON. Types refer to `service/src/schemas/*`.

## Auth

Users sign in on the console with Google (NextAuth / Auth.js v5). Only verified emails whose domain is in `ALLOWED_EMAIL_DOMAINS` (env, comma-separated, no default; required in production) are admitted. Zoho does not decide access. The service never sees Google tokens: the console proxy (`console/src/app/sapi/[...path]/route.ts`) signs every `/api/*` request with these headers:

| Header | Value |
|---|---|
| `x-user-email` | The signed-in user's email |
| `x-user-name` | The signed-in user's display name (ASCII; may be empty) |
| `x-auth-ts` | Unix time in milliseconds |
| `x-auth-sig` | Hex `HMAC-SHA256(SERVICE_SHARED_SECRET, "${email}.${name}.${ts}")` |

The service verifies the signature (timing-safe) and rejects a timestamp more than 60 s from its clock (401). It then admits any email whose domain is in `ALLOWED_EMAIL_DOMAINS`; any other domain gets 403 ("Your Google account's domain isn't allowed"). The session user id is the lowercase email. The role is resolved in this order:

1. `OPS_ADMIN_EMAILS` (env): always `ops_admin` (bootstrap admins; cannot be changed in the console).
2. `user_roles` in the Sales OS DB, managed on the console Users page.
3. `MANAGER_EMAILS` (env, optional): `manager`.
4. `defaultRole` from `config/users.yaml` (`salesperson`).

For "own records" filtering only, the service looks the email up case-insensitively in `crm.listUsers()` (cached 10 min, best effort) and sets `zohoUserId`. If Zoho is down or there is no match, login still succeeds and a salesperson simply owns no records. Ownership checks (records, review assignees, queue) compare against `zohoUserId` when present, otherwise the session id (dev-login, where the id is a CRM user id). Every Google sign-in is recorded in a users-seen list. `SERVICE_SHARED_SECRET` is required in production.

Only when `ENABLE_DEV_LOGIN=true` (and never in production), the service also accepts the HMAC session cookie `sos_session` set by dev-login. Otherwise the cookie is ignored. The service refuses to start with `ENABLE_DEV_LOGIN=true` or the default `SESSION_SECRET` when `NODE_ENV=production` or `PUBLIC_BASE_URL` is not localhost.

| Method | Path | Notes |
|---|---|---|
| GET | `/auth/config` | `{devLogin: boolean}`. Public; the console shows the dev-login form only when true |
| POST | `/auth/dev-login` `{userId}` | **Only when ENABLE_DEV_LOGIN=true and NODE_ENV≠production** (404 otherwise). Sets `sos_session`. For local dev against fakes; the console calls it through `/sapi/auth/dev-login` |
| POST | `/auth/logout` | Clears the dev cookie |
| GET | `/api/me` | `{id, email, name, role, zohoUserId}`. Role is `salesperson`, `manager` or `ops_admin`; `zohoUserId` is null when unresolved |
| GET | `/api/admin/users` | **ops_admin.** `[{email, name, role, source: 'env'\|'db'\|'default', lastSeenAt, locked}]`: users seen, pre-assigned emails and env admins |
| PUT | `/api/admin/users/:email` `{role}` | **ops_admin.** Sets the DB role (works before first sign-in). 409 for an `OPS_ADMIN_EMAILS` admin or when demoting the last admin. Audited as `user_role_changed` |

## Reviews (§11)

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/api/reviews` | `?kind=&status=pending&mine=1&limit=` | `ReviewItem[]`. Salespeople see only their own items; managers and ops see all |
| GET | `/api/reviews/:id` | | `{item: ReviewItem, record: object, audit: AuditEntry[]}`. For roles outside `policy.transcripts.viewerRoles`, `discovery_facts` payloads lose `summary`, `actionItems` and evidence quotes (`transcriptRedacted: true`); this applies to every review response |
| POST | `/api/reviews/:id/approve` | `{edits?: object, note?: string}` | `{item, result}`. Returns 409 if the item is no longer pending. If the decision is committed but applying it fails, a pending copy is created (`payload.reopenedFrom`) so it can be approved again |
| POST | `/api/reviews/:id/reject` | `{note: string}` | `{item}` |

**Fields that can be edited, by kind:**
- **outreach_draft:** `subject`, `body`, `toEmail`.
- **discovery_facts:** `fields: {[field]: value}`, the accepted values; `include: string[]`, the fields to write.
- **stage_suggestion:** `stageEvidence`, plus the evidence fields.
- **handover:** `checklist`, `receivingOwnerId`.
- **lead_quality:** `action: "create_new" | "merge_into" | "adopt" | "discard"` and `targetId`. `targetId` must be one of `payload.candidates`; a salesperson may only target a lead they own (otherwise 403). `create_new` accepts `ownerId` only from a manager or ops_admin, and it must be an active CRM user (422 otherwise).
- **handover:** approval returns 422 unless the opportunity is currently `won`.
- **send_unknown:** approve requires `outcome: "sent" | "not_sent"` (or `wasSent: boolean`); a bare approve is 422.
- **outreach_draft:** an edited `toEmail` that belongs to an opted-out lead or contact is 422.

## Outreach for manual channels

| Method | Path | Body |
|---|---|---|
| POST | `/api/outreach/:reviewId/mark-sent` | `{channel}`. Only for an approved draft on a manual channel. Logs an Activity |
| POST | `/api/records/:type/:id/mark-replied` | `{channel, note?}`. Emits `outreach.response` |

## Briefs, queue and records

| Method | Path | Returns |
|---|---|---|
| GET | `/api/briefs/:type/:id` | `PreCallBrief` (`type` is `lead` or `opportunity`). Cached for 1 h; `?refresh=1` regenerates it |
| GET | `/api/queue` | `{items: Array<NextAction & {recordTitle, overdue}>}` for the current user |
| GET | `/api/records/:type/:id` | A canonical record plus `audit` |

## Manager (manager and ops_admin roles)

`GET /api/manager/overview` returns:

```json
{ "stale": [], "overdue": [], "stageAging": [{"stage":"proposal","count":3,"avgDays":6.2}],
  "nextActionCoverage": {"leads":0.97,"opportunities":1}, "funnel": {"enriched":0,"qualified":0,"contacted":0,"engaged":0,"discovery":0,"won":0,"lost":0} }
```

## Ops (ops_admin role)

| Method | Path | Notes |
|---|---|---|
| GET | `/api/ops/dead-letters` | `DeadLetter[]` |
| POST | `/api/ops/dead-letters/:id/replay` | Republishes the event; the idempotency key is released first |
| GET | `/api/ops/summary` | `{eventsByStatus, deadLetterCount, backlog, duplicateRate, errorRate}` |

## Leads and enrichment (Zoho is read-only; enrichment is stored in Sales OS only)

A salesperson sees and enriches only leads they own in Zoho. Managers and ops see all.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/leads?counts=1&…` | Tab counts `{counts:{pass, stale, hold, review, pending, none, all}, capped}` for the same filters as the list (date, tier, service, source, owner, search, enriched, follow-up; `gate` and `cursor` ignored). From the lead mirror every matching lead is counted (`capped:false`); live from Zoho it stops at 10,000 leads (`capped:true`). |
| GET | `/api/leads?search=&status=&enriched=yes\|no&gate=pass\|hold\|pending\|none&cursor=` | Zoho leads, newest first, 50 a page: `{items:[Lead & {createdAt, rawStatus, enrichment:{status, lastEnrichedAt, providers}, research:{status, gate, preScore, priority, dm, reasons, researchedAt}}], nextCursor}`. `status` is the raw Zoho `Lead_Status`. `enriched` and `gate` filter the current page only. `research.status` is `none` \| `requested` \| `done` \| `failed` \| `skipped` (decided from the Zoho title, no AI call). |
| GET | `/api/leads/:id` | `{lead, profile:{zohoLeadId, fields:{<field>:{value, source, at}}, lastEnrichedAt}, history:[EnrichmentRecord without raw data], research:{latest, lastDone, history}}`. `latest` and `lastDone` are ResearchRecords `{id, status, reason, data?, gate?, usage?, model?, promptVersion?, error?, requestedAt, completedAt?}`; `history` rows omit `data`. 403 if not owner (salesperson), 404 if missing. |
| POST | `/api/leads/:id/research` | Research first (Claude + web search), then the gate. Body `{force?, includeExcluded?}` (manager/ops only). Returns `{status, researchId?, gate?, enrichment?}`: 202 `queued`, 429 `research_capped` (daily or monthly), 200 `held` \| `passed` \| `skipped_recent` \| `already_requested` \| `excluded` \| `not_found`. `held`/`passed` without an AI call happen when the Zoho title alone decides, or research is unavailable. On pass, enrichment is queued (Apollo first; Clay only if Apollo finds nothing or `clayIfMissing` fields are empty). |
| POST | `/api/leads/:id/enrich` | Body `{force?:boolean, includeExcluded?:boolean, override?:boolean}`. With the research gate on (default): 409 `{status:"research_required"}` when the lead has not been researched, 409 `{status:"gate_hold", gate}` when it was held, unless `override:true` ("Enrich anyway", any role; written to the audit log as `enrichment.override`). Caps still apply. Both are manager/ops only (403 otherwise). `force` bypasses `refreshDays` but still needs `forceMinHours` since the last attempt (else 429 `too_soon`) and never the one-request-per-provider-per-day rule; excluded/converted leads also need `includeExcluded`. Each user has a per-provider daily limit (`onDemandPerUserDailyCap`, 429 `user_capped`). Returns `{status, providers:[{provider, status, enrichmentId?}]}`: 202 `queued`, 429 `capped` \| `user_capped` \| `too_soon`, 200 `skipped_recent` \| `already_requested` \| `excluded` \| `no_providers`. |
| GET | `/api/enrichment/usage` | `{day, providers, caps:{new, backfill, on_demand, on_demand_per_user}, used:[{provider, bucket, used}], queue:{requested, done, not_found, failed}, refreshDays, strategy, research:{enabled, available, model, caps:{new, backfill, on_demand, monthly}, usedThisMonth, month, maxWebSearches, refreshDays}, gate:{enabled, minPreScore, researchByStatus}}`. `used` includes `provider:"research"` rows. |

## Webhooks (no session; each is authenticated by a secret)

| Method | Path | Auth |
|---|---|---|
| POST | `/webhooks/clay` | Header `x-clay-secret` = `CLAY_WEBHOOK_SECRET` |
| POST | `/webhooks/clay/enrichment` | Header `x-clay-secret` = `CLAY_WEBHOOK_SECRET`. Body `{request_id, zoho_lead_id, ...fields}` (docs/clay-setup.md). 200 `{ok, status}`; duplicate 200 `{ok, duplicate:true}`; unknown `request_id` or mismatched `zoho_lead_id` 404 |
| POST | `/webhooks/fireflies` | Signature header verified with `FIREFLIES_WEBHOOK_SECRET` |
| POST | `/webhooks/zoho/:event` | Query `?token=` = `ZOHO_WEBHOOK_TOKEN`. `event` is `owner-changed`, `stage-changed`, `meeting-created`, `email-received` or `record-updated` |

## Health

`GET /healthz` returns `{ok:true}`. `GET /metrics` returns Prometheus text format.

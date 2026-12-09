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

## API keys (other apps)

Other apps call the same `/api/*` endpoints with a key, the way you use an Apollo or Clay key. An ops admin creates keys in the console (**Admin → API keys**). A key is shown once, and only its sha256 hash is stored.

```bash
curl https://<service-host>/api/leads?search=acme -H "x-api-key: sos_live_..."
# or: -H "Authorization: Bearer sos_live_..."
```

- **Base URL:** the service's public host. This is the same host Zoho and Clay webhooks call; it is not the console. Calls do not go through the console's `/sapi` proxy, which only signs Google users.
- **What a key can do:**
  - A key has a **role** (salesperson, manager or ops_admin) and gets exactly that role's access.
  - A key can **act as** a person (`actsAsEmail`). It then sees that person's leads, reviews and allocation queue, as the person would. A salesperson key must act as someone. A key whose person was removed from Sales OS gets 403.
  - A key can instead **act for any person** (`actsForAny`). This is for an app many people use that signs them in itself, such as a dialer. The app names the person on each call in the `x-act-as: person@company.com` header.
    - The call sees what that person may see: their own role, capped at the key's role. For example, a manager named on a salesperson key gets salesperson access.
    - The same rules as console sign-in apply. The email's domain must be in `ALLOWED_EMAIL_DOMAINS`, and a person removed from Sales OS gets 403.
    - Without the header, a salesperson key returns 400 `act_as_required`. A manager or admin key acts with its own role.
    - `x-act-as` on any other key returns 403 `act_as_not_allowed`.
    - `GET /api/me` returns `id: "api:<keyId>:<email>"`, the person's `email` and `role`, and `name: "<email> via API: <key name>"`. Each person is a separate caller: per-person caps, snoozes and "by" fields never mix two people on one key.
  - Changes are audited with `actorId = api:<keyId>` and, where routes set it, `source = "api"`. `GET /api/me` returns `{id: "api:<keyId>", role, email, apiKey: true}`.
- **Never with a key:** `/api/admin/*`, which covers users, roles and API keys themselves (403).
- **"Can spend" (off by default)** is needed for endpoints that spend AI, Apollo or Clay credits or act outside the app. Without it these return 403 `spend_not_allowed`:
  - `POST /api/leads/:id/research`, `/api/leads/:id/enrich`, `/api/leads/:id/contacts/reveal`, `/api/leads/bulk`
  - `POST /api/research/rerun`, unless `dryRun: true`
  - `POST /api/research/recheck`, unless `noEnrich: true`
  - `POST /api/enrichment/enrich-ready`
  - `GET /api/briefs/:type/:id` (the AI writes a brief when none is saved)
  - `POST /api/reviews/:id/approve` (it can send an email)
  - `POST /api/allocation/lead/:id/zoho-owner`
  - `POST /api/leads/:id/status` (it writes the Zoho Lead Status when Zoho is writable)
  - `POST /api/ops/dead-letters/:id/replay`

  The usual daily, monthly and per-user caps still apply.
- **Rate limit:** each key has its own calls-per-minute limit (default 60, at most 600). Over the limit returns 429 `rate_limited` with a `Retry-After` header in seconds. Its `limit` field says which limit refused: `person` (a key acting for someone via `x-act-as`: only that person is over their share) or `key` (the whole key: 20 times its limit when it acts for people, or a key that names nobody).
  - A key that can **act for any person** gives **each person** that many calls a minute (one rep's app asking a lot never uses up another's). The whole key also has a ceiling of 20 times the limit, so a made-up `x-act-as` cannot get past it.
  - A refused call is logged for the person it was made for.
- **Errors:**
  - 401 `unauthorized`: wrong, revoked or expired key.
  - 400 `act_as_required` or `invalid_act_as`; 403 `act_as_not_allowed` (see "act for any person" above).
  - 403 `forbidden`: role, ownership, admin page, or a removed person or disallowed domain in `x-act-as`.
  - 403 `spend_not_allowed`.
  - 429 `rate_limited`, or a cap: `research_capped`, `capped`, `user_capped`.
- **Call log:** every call made with a key is stored in `api_request_log` and shown in **Admin → API keys → Call log**. Calls with a wrong key are logged too, with the key prefix only.
  - Stored for each call: key, method, route, path, status, ms, ip, error code, and the person the call was made for (`x-act-as`, or the key's acts-as email).
  - Request bodies and query strings are never stored.
  - Rows are kept 90 days (daily `apiLogPurge` job).

| Method | Path | Notes |
|---|---|---|
| GET | `/api/admin/api-keys` | **ops_admin, console only.** `ApiKey[]`, newest first: `{id, name, prefix, role, actsAsEmail, actsForAny, canSpend, ratePerMin, createdBy, createdAt, lastUsedAt, expiresAt, revokedAt}`. Never the key or its hash |
| POST | `/api/admin/api-keys` `{name, role, actsAsEmail?, actsForAny?, canSpend?, ratePerMin?, expiresAt?}` | **ops_admin, console only.** 201 with the `ApiKey` plus `key`, the only time it is returned. `actsAsEmail` and `actsForAny` cannot both be set. `expiresAt` is a date (end of that UTC day) or a timestamp. Audited as `api_key_created` |
| POST | `/api/admin/api-keys/:id/revoke` | **ops_admin, console only.** The key stops working at once. Audited as `api_key_revoked` |
| DELETE | `/api/admin/api-keys/:id` | **ops_admin, console only.** Deletes the key: gone from the list, and an active key stops working at once (401). Its calls stay in the API log, shown as "Deleted key" with the prefix. `{ok, id, was: "active"\|"revoked"\|"expired"}`; 404 when unknown. Audited as `api_key_deleted` |
| GET | `/api/admin/api-log?keyId=&actedAs=&status=ok\|error\|<code>&from=&to=&cursor=&limit=` | **ops_admin, console only.** `{rows:[{seq, keyId, keyName, keyPrefix, method, route, path, status, ms, ip, errorCode, actedAs, at}], nextCursor}`, newest first, `limit` up to 500 (default 100). Pass `nextCursor` back as `cursor` for the next page |

### Phone lookup (dialers)

`GET /api/leads/by-phone?phone=+91%2098765%2043210` finds leads for dialers that know only the number, such as UIC Dialer.
- **Matching:** the number can be in any format, and it matches on the last 10 digits. Fewer than 10 digits returns 400 `invalid_phone`.
- **Result:** `{phone, leads:[{id, name, company, email, phone, status, converted, createdAt, ownerId, ownerName, tier: "A"|"B"|"C"|null, research, allocation}]}`.
  - Open leads come first, then the newest.
  - `research` is the same summary as the Leads list: gate, priority, tier reason, decision maker and reasons.
  - `allocation` is `{rep, repName, assignedAt, closed, outcome, callbackAt, outcomePending, calls, lastCallAt}`, or null when Sales OS never allocated the lead.
- **Salesperson keys** see only leads they own or that were allocated to them.
- **Lead mirror required:** without it the call returns 501.
- **Cost:** free; no "Can spend" needed.

### Connecting a dialer (one key for every rep)

The dialer signs each rep in itself (UIC Dialer uses their Google account). Sales OS needs no OAuth for this.
1. In **Admin → API keys**, create one key with **Can act for any person** on and "Can spend" off. Salesperson role is enough for reps' own lists. "Calls a minute" is for each person (the default 60 is plenty).
2. Keep the key on the dialer's server only, never in the phone app.
3. On each call, the dialer's server sends `x-api-key` and `x-act-as: <the signed-in rep's email>`. The rep then sees only their own leads:
   - `GET /api/allocation/mine`: who to call (open leads, callbacks, outcome pending).
   - `GET /api/leads/:id`: phone number and research.
   - `GET /api/leads/by-phone?phone=`: who is calling.
   - `POST /api/allocation/lead/:id/call` and `/outcome`.
4. Call logs go to `POST /webhooks/dialer` with the same key (no `x-act-as` needed); `DIALER_WEBHOOK_SECRET` is not needed. These webhook calls don't count toward the key's calls a minute, so a busy team never makes Sales OS drop a call log.

New reps need no new key. A rep removed from Sales OS is refused at once. Revoking the one key cuts the dialer off. The call log shows which rep each call was for.

### Instant updates to the dialer (Admin → Dialer link)

When a lead is given to a rep, moved to another rep, or closed, Sales OS sends `POST <address>` with `Authorization: Bearer <token>` and the body `{"event": "allocated" | "moved" | "closed", "leadId": "<id>"}`. The dialer answers quickly and then reads that rep's `GET /api/allocation/mine` itself.
- **Order isn't guaranteed.** Treat an event as "something changed for this lead", not as the final state; the rep's list is the truth.
- **Settings:** an ops admin sets the address, token and on/off switch in the console. The token is never shown again, only its last 4 characters.
  - The address must be https. On the live server it must be a public host, with no password in it.
  - Redirects are not followed.
  - "Send test event" posts `{"event": "test"}` and shows the answer.
- **Sending:** each change is a `dialer.notify` job.
  - No answer, 408, 429 or 5xx is retried with backoff, then dead-lettered (Admin → Ops).
  - Any other 4xx is logged and not retried.
  - Changes made while the link is off are not sent later.
  - A failed send never holds up allocation.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/admin/dialer-link` | **ops_admin, console only.** `{url, enabled, token: {set, hint}, updatedAt, updatedBy, lastSend}` |
| PUT | `/api/admin/dialer-link` `{url?, token?, enabled?}` | **ops_admin.** A new token replaces the old (20 to 500 characters). `token: null` removes it and switches the link off. Switching on needs an address and token. Audited as `dialer_link_updated`, never with the token |
| POST | `/api/admin/dialer-link/test` | **ops_admin.** Posts `{"event":"test"}` now. Returns `{status, ok, body}` |
| PUT | `/api/dialer-link` `{url, token}` | **The dialer's own key only** (one that can act for any person; no `x-act-as`, or 400). Same checks as Admin. Saves the link, switches it on, then sends `{"event":"test"}` and returns `{ok, status, ms}`, plus `error` (the real reason, e.g. `TypeError: fetch failed (UND_ERR_SOCKET …)`) when not ok; status 0 = no answer. An address that redirects (3xx) is saved switched off. Audited as `dialer_link_updated` by `api:<keyId>`, source `api` |
| GET | `/api/admin/dialer-link/health` | **ops_admin, console only.** Is the connection working? `{status: "ok"\|"check"\|"off", keys, hours: 24, link:{enabled, lastSend}, asked:{people, calls, lastAt}, callLogs:{calls, lastAt}, outcomes:{calls, lastAt}, refused:{total, rateLimited, people:[{who, calls}], other:[{status, method, route, calls}]}, pendingOutcomes, warnings:[text]}`. Counts what the dialer's keys (live keys that can act for any person) did in the last 24 hours, from the API log. `refused.total` is every call that failed (status 400 and up); `people` are the people whose "my leads" request got 403 (email not allowed in Sales OS, or removed), top 5; `other` is every other refusal by status and route, top 5. Warnings: no dialer key, updates off, last update failed, no "my leads" request for 60 **working** minutes (or in 24 hours with 60 working minutes in them; nothing on a Sunday or before Monday opens), calls refused over the limit, a person refused |
| GET | `/api/dialer-link` | **The dialer's own key only.** `{url, enabled, lastEventAt, lastStatus, lastError}`, never the token |

### Endpoint index

Everything a key can call. "Mgr" means manager or ops_admin; "own" means a salesperson only sees or acts on their own (or allocated) records. 💳 means the key needs "Can spend".

| Area | Endpoints |
|---|---|
| Me | `GET /api/me` |
| Leads | `GET /api/leads`, `GET /api/leads/:id`, `GET /api/leads/by-phone?phone=`, `GET /api/leads/options`, `GET /api/leads/owners` (own); `POST /api/leads/:id/linkedin`, `POST /api/leads/:id/status` 💳, `POST /api/leads/:id/research` 💳, `POST /api/leads/:id/research/:rid/feedback` (own); `POST /api/leads/:id/enrich` 💳, `POST /api/leads/:id/contacts/reveal` 💳, `POST /api/leads/bulk` 💳, `POST /api/leads/:id/review` (Mgr); `GET /api/enrichment/usage` |
| Research (Mgr) | `POST /api/research/recheck` (💳 unless `noEnrich`), `POST /api/research/rerun` (💳 unless `dryRun`), `POST /api/research/import`, `GET\|POST /api/research/batch`; `POST /api/enrichment/enrich-ready` 💳 |
| Today and queue | `GET /api/queue`, `GET /api/today/snoozes`, `POST\|DELETE /api/leads/:id/snooze` |
| Reviews | `GET /api/reviews`, `GET /api/reviews/count`, `GET /api/reviews/:id`, `POST /api/reviews/:id/approve` 💳, `POST /api/reviews/:id/reject` (own); `POST /api/reviews/dismiss-unlinked` (Mgr) |
| Outreach and records | `POST /api/outreach/:reviewId/mark-sent`, `POST /api/records/:type/:id/mark-replied`, `GET /api/records/:type/:id`, `GET /api/briefs/:type/:id` 💳 (own) |
| Allocation | `GET /api/allocation/mine`, `GET /api/allocation/lead/:id`, `POST /api/allocation/lead/:id/call`, `POST /api/allocation/lead/:id/outcome`, `POST /api/allocation/reps/:key/status` (own); `GET\|PUT /api/allocation/config`, `GET /api/allocation/board`, `GET /api/allocation/report`, `POST /api/allocation/lead/:id/assign`, `POST /api/allocation/lead/:id/zoho-owner` 💳 (Mgr); `POST /api/allocation/run` (ops_admin) |
| Reports (Mgr) | `GET /api/overview`, `GET /api/manager/overview`, `GET /api/sales-report`, `PUT /api/ad-spend` (`{month, kind: campaign\|source\|utm, key, amount\|null}`: ad spend for one row of the report's Campaigns, Lead sources or UTM table; answers `{ok, month, kind, key, before, amount}`, the report shows cost per lead / deal / won), `GET /api/owner-workload` |
| Ops | `GET /api/ops/llm-keys` (Mgr); `GET /api/ops/summary`, `GET /api/ops/dead-letters`, `POST /api/ops/dead-letters/:id/replay` 💳 (ops_admin) |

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
| POST | `/api/leads/:id/status` | Sets the lead's status. Body `{status}`: a value of the Zoho Lead Status list (`GET /api/leads/options` returns it). The lead's owner, or a manager / ops. Returns `{from, to, changed, waitingForZoho}`. Zoho read-only (today): saved in Sales OS and shown as the lead's status everywhere (lists, filters, counts, reports); `waitingForZoho` is true and `GET /api/leads/:id` adds `lead.statusWaiting:{zohoStatus, at, by}`. When Zoho writing is switched on, waiting statuses are written to Zoho by the lead sync (25 per run), unless Zoho's own status changed meanwhile (Zoho's value is kept). Zoho writable: written to Zoho at once. 400 `invalid_status`, 404 `not_found`, 409 `converted`. `GET /api/leads/:id/status-history` lists these picks under `salesOs:[{at, from, to, by, source:"sales_os"}]`. |
| POST | `/api/leads/:id/research` | Research first (Claude + web search), then the gate. Body `{force?, includeExcluded?}` (manager/ops only). Returns `{status, researchId?, gate?, enrichment?}`: 202 `queued`, 429 `research_capped` (daily or monthly), 200 `held` \| `passed` \| `skipped_recent` \| `already_requested` \| `excluded` \| `not_found`. `held`/`passed` without an AI call happen when the Zoho title alone decides, or research is unavailable. On pass, enrichment is queued (Apollo first; Clay only if Apollo finds nothing or `clayIfMissing` fields are empty). |
| POST | `/api/leads/:id/enrich` | Body `{force?:boolean, includeExcluded?:boolean, override?:boolean}`. With the research gate on (default): 409 `{status:"research_required"}` when the lead has not been researched, 409 `{status:"gate_hold", gate}` when it was held, unless `override:true` ("Enrich anyway"; written to the audit log as `enrichment.override`). Caps still apply. A salesperson may enrich an own lead that passed; `override`, `force` and `includeExcluded` are manager/ops only (403 otherwise). `force` bypasses `refreshDays` but still needs `forceMinHours` since the last attempt (else 429 `too_soon`) and never the one-request-per-provider-per-day rule; excluded/converted leads also need `includeExcluded`. Each user has a per-provider daily limit (`onDemandPerUserDailyCap`, 429 `user_capped`). Returns `{status, providers:[{provider, status, enrichmentId?}]}`: 202 `queued`, 429 `capped` \| `user_capped` \| `too_soon`, 200 `skipped_recent` \| `already_requested` \| `excluded` \| `no_providers`. |
| GET | `/api/enrichment/usage` | `{day, providers, caps:{new, backfill, on_demand, on_demand_per_user}, used:[{provider, bucket, used}], queue:{requested, done, not_found, failed}, refreshDays, strategy, research:{enabled, available, model, caps:{new, backfill, on_demand, monthly}, usedThisMonth, month, maxWebSearches, refreshDays}, gate:{enabled, minPreScore, researchByStatus}}`. `used` includes `provider:"research"` rows. |

## Webhooks (no session; each is authenticated by a secret)

| Method | Path | Auth |
|---|---|---|
| POST | `/webhooks/clay` | Header `x-clay-secret` = `CLAY_WEBHOOK_SECRET` |
| POST | `/webhooks/clay/enrichment` | Header `x-clay-secret` = `CLAY_WEBHOOK_SECRET`. Body `{request_id, zoho_lead_id, ...fields}` (docs/clay-setup.md). 200 `{ok, status}`; duplicate 200 `{ok, duplicate:true}`; unknown `request_id` or mismatched `zoho_lead_id` 404 |
| POST | `/webhooks/dialer` | Header `x-dialer-secret` = `DIALER_WEBHOOK_SECRET`, or an API key (`x-api-key` / Bearer) that can act for any person or has a manager / admin role (a key for one person gets 403; a key is judged on its own, so a wrong key is 401 even with the secret). Key calls are in the API call log and don't count toward the key's calls a minute. Body `{leadId \| phone, callId, startedAt?, durationSec?, recordingUrl?, rep?, outcome?, callbackAt?}`. With only `phone` (any format, last 10 digits), the call goes to the lead Sales OS allocated with that number: open first, then the same `rep`, then the newest. 200 `{ok:true, leadId}`; 404 `no_allocated_lead`; 400 without `callId` or a usable lead id or phone. **`outcome`** sets the outcome in the same step, so the rep is not asked for it again: `connected`, `no_answer`, `callback`, `not_fit`, `wrong_number`, or the dialer's own words (`Interested` = connected, `Call back`, `Not interested` = not_fit, `No answer`, `Wrong number`; any case). A callback needs `callbackAt`; send times with their zone (`2026-12-10T11:00:00+05:30`). The outcome goes on the call, and on the lead when it is the lead's newest call (a late log of an older call never overwrites a newer outcome); `not_fit` and `wrong_number` close the lead. **A call's outcome is set once**: the same call log sent again, or with another outcome, changes nothing (a retry never undoes a change made later in Sales OS); the answer then shows the outcome the call has, with `outcomeError: "outcome_already_set"` when it differs. A `startedAt` in the future counts as now. A word Sales OS does not know, or a callback without a time, never loses the call: it is logged, and the answer adds `outcomeError: "unknown_outcome" \| "callback_time_required"` (with `outcome: "<word>"` when it was applied) |
| POST | `/webhooks/fireflies` | Signature header verified with `FIREFLIES_WEBHOOK_SECRET` |
| POST | `/webhooks/zoho/:event` | Query `?token=` = `ZOHO_WEBHOOK_TOKEN`. `event` is `owner-changed`, `stage-changed`, `meeting-created`, `email-received` or `record-updated` |

## Health

`GET /healthz` returns `{ok:true}`. `GET /metrics` returns Prometheus text format.

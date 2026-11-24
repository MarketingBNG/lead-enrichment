# Sales OS operations runbook

Audience: ops_admin. The console's **Ops** page (`/api/ops/*`) and `GET /metrics` are the main tools. Every CRM write is in the audit log (§13), and every event has an idempotency key (§14).

## Zoho read-only mode (default)

`ZOHO_READ_ONLY` defaults to `true`. In this mode:

- The Zoho adapter rejects every write with `ReadOnlyError` before any HTTP request is made: createLead, updateLead, updateOpportunity, transitionStage, convertLead, createTask, completeTask, addNote, logActivity, sendEmail and upsertConversation. At the HTTP layer, only `GET` and `POST /coql` (COQL is a read) are allowed through.
- The CRM is wrapped in `OverlayCrm`. Reads come from Zoho with local changes merged on top. Writes go to the local overlay store (Postgres tables `overlay_*`, migration `003_overlay.sql`). Records created only in Sales OS have ids that start with `local_`.
- Email is never sent by the system. Approving an email draft returns `{ awaitingManualSend: true }` with "Copy and send from your mailbox". The rep sends it and clicks **Mark sent**, which logs a local activity. Opt-out and recipient checks still run at approval. `policy.connectedChannels` is treated as empty, and email is treated as a manual channel.
- Every local write is still audited, with `source = "overlay"`. The original source is kept at the start of `reason`, for example `[review:outreach_draft] ...`.
- Zoho records are never flagged `Sales_OS_Managed`, so stale and reconciliation jobs see only records that Sales OS manages in the overlay.

To check: `SELECT record_type, count(*) FROM overlay_records GROUP BY 1;`. Any `ReadOnlyError` in the logs means a code path tried to write to Zoho and was blocked. That is safe, but report it as a bug.

## Dead-letter queue (DLQ): inspect and replay

**Why events land here.** An event lands in `dead_letters` after 5 failed attempts, with bounded exponential backoff from 30 s up to about 1 h.

1. Open Ops → Dead letters (`GET /api/ops/dead-letters`). Read the `reason`.
2. Fix the cause first: auth, config mapping, provider outage or a data issue. Replaying without a fix only dead-letters the event again.
3. Press **Replay** (`POST /api/ops/dead-letters/:id/replay`). The idempotency key is released, and the event is republished **once**. The handlers are idempotent, so a replay never duplicates a CRM record.
4. Check the event reaches `done` and an audit entry appears.

- **Many dead letters with the same reason.** Fix the cause, then replay them one by one. Watch `errorRate`.
- **Never replay a send.** Customer emails are not in the DLQ path. See the next section.

## Outcome-unknown sends

**How sends work.** Email sends are keyed on the approval (review-item id). A `send_attempts` row is written before the provider call.
- **State `unknown`.** The request timed out, or returned a 5xx after it left. There is **no automatic retry.** The item returns to the rep with "confirm whether it sent".
- **What the rep does.** The rep checks the Zoho email history on the record.
  - **It was sent:** mark it sent. The ledger moves to `sent`.
  - **It was not sent:** the rep re-approves, which creates a new approval and a new key.
- **Ops never forces a resend** on behalf of a rep (§11).

## Provider authentication failure

**Alert:** `provider_auth_failed`, with the provider named.

| Provider | Check | Fix |
|---|---|---|
| Zoho | Token refresh returns `invalid_code` or `invalid_client` | Regenerate the refresh token with the service scopes (docs/zoho-setup.md step 1). Update the `ZOHO_REFRESH_TOKEN` secret and restart. Check that `ZOHO_ACCOUNTS_URL` and `ZOHO_API_DOMAIN` match the data center (D12). |
| Apollo | 401 or 403 | Rotate `APOLLO_API_KEY`. Check the plan credits. |
| Fireflies | 401 on GraphQL | Rotate `FIREFLIES_API_KEY`. |
| Anthropic | 401, or 429 for quota | Rotate `ANTHROPIC_API_KEY`. Check the usage limits. Drafts and extraction pause, and nothing customer-facing is affected. |
| Clay or Fireflies webhooks | Webhooks rejected with 401 | The secret differs between the provider and the env. Re-sync `CLAY_WEBHOOK_SECRET` or `FIREFLIES_WEBHOOK_SECRET`. |

Events that failed during the outage retry on their own. Any that reached the DLQ need a replay.

## Nightly reconciliation report

The report lists:
- active records with **no owner**
- **no stage or status**
- **no next action** (`Next_Action_At` empty or in the past)
- likely **duplicates**
- **failed syncs**

How to handle each:
- **No next action:** the engine already created a recovery Task. Escalate only when the SLA is breached (D8).
- **Duplicates:** review them in the Lead-quality queue. **Never** merge in bulk.
- **Failed syncs:** they appear as dead letters. Handle them as in the DLQ section above.

AC2 expects 0 active, assigned leads without an owner or `Next_Action_At`. A non-zero count is a defect to investigate.

## Alert meanings

| Alert | Meaning | Action |
|---|---|---|
| `dlq_growth` | Dead letters increased past the threshold | See the DLQ section |
| `provider_auth_failed` | A provider rejected the credentials | See the provider authentication section |
| `backlog_high` | Pending or retrying events above the threshold | Check provider latency and Zoho 429s (token bucket), and scale the workers |
| `zoho_rate_limited` | Sustained HTTP 429 from Zoho | Lower the poll frequency, and check the edition's API credit limit |
| `send_outcome_unknown` | An email send is in state `unknown` | The rep confirms (see outcome-unknown sends) |
| `reconciliation_exceptions` | The nightly report found exceptions | See the reconciliation section |

Alerts go to `ALERT_WEBHOOK_URL` (an email relay or a Cliq incoming webhook). They are sent for actionable failures only.

## Rotating secrets

All secrets live in Coolify secrets or `.env`, never in git. To rotate one:

1. Generate the new value at the provider. For webhook secrets, use `openssl rand -hex 32`.
2. **Webhook secrets** (`ZOHO_WEBHOOK_TOKEN`, `CLAY_WEBHOOK_SECRET`, `FIREFLIES_WEBHOOK_SECRET`):
   - Update the env secret and redeploy.
   - **Immediately** update the sender: Zoho webhook URLs (docs/zoho-setup.md step 7), the Clay HTTP action header, and the Fireflies webhook settings.
   - Deliveries rejected in between are retried by the provider, or recovered by the poll fallback and reconciliation.
3. **API keys and refresh tokens:** update the secret, redeploy, then revoke the old value at the provider.
4. **`SESSION_SECRET`:** rotating it signs out every console user. Do it off-hours.
5. Record the rotation date in the ops log.

## Useful checks

- `GET /healthz` returns `{ok:true}`. `GET /metrics` gives event latency, error rate, duplicate rate, stale count and backlog.
- `GET /api/ops/summary` returns `{eventsByStatus, deadLetterCount, backlog, duplicateRate, errorRate}`.
- **Migrations:**
  - Run `node dist/store/postgres/migrate.js`.
- **Lead mirror** (Leads page reads a Postgres copy of the Zoho leads, see architecture.md): the kv key `leadMirror:state` holds `fullLoadCompletedAt`, `lastSyncAt`, `modifiedCursor`, `lastReconcileAt`, `lastReconcileAttemptAt`, `incomplete` (set = some leads could not be read, the page reads Zoho live), `lastError`. The first full load takes a few minutes (about 200 leads per Zoho read); until it completes the page reads Zoho live. If `lastSyncAt` is over 10 minutes old the page falls back to Zoho live (warning "lead mirror is stale" in the log). To switch it off set `enrichment.leadMirror.enabled: false` in config/enrichment.yaml; to rebuild the copy, delete the `leadMirror:state` kv row and truncate `zoho_leads`.

## Research gate: form signals (GATE_RULES_VERSION 2026-11-20.form-signals)

Zoho form fields are read only: `Services_Required`, `Description`, `Lead_Source`, `Client_Category` (parsed by `service/src/core/lead-form.ts`).
Score changes (config `enrichment.gate`, defaults): bundled / multi-service ask +20, referral source +20, timeline now/30 days +15,
investor or funding requirement (research) +15 or form reason "funding" +5, compliance filing gap +5, revenue over $150k +5,
US hiring +10, "Exploring only" -15, idea stage with no website and no domain -10.
Holds (Tier 0, free): website spam -> `junk_lead`; `bank_account_only`, `visa_only`, `wealth_management_only`, `non_profit_or_course`.
Canada, UAE and Singapore setups are never held for geography.
Individual track: the form names a service but there is no real company -> passes at Tier 0 as decision maker, no research and no
automatic enrichment; tier P1 (now/30 days or referral), P3 (exploring, unless tax), else P2.
Referral partners (CA/CPA/accountant/lawyer by title or firm) are never held for role reasons.
`maxEmployees: 0` and `holdPublicCompanies: false`: large and listed companies are no longer held.
Follow-up due (Leads page): exactly one Zoho call, older than 7 days, none since (read via COQL on Calls; VERIFY the What_Id filter in production).

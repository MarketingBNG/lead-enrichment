# Sales OS

Sales OS is a human-in-the-loop sales operating system.
- **Zoho CRM** is the system of record, and Sales OS treats it as **strictly read-only** (`CRM_READ_ONLY=true`, the default; the older name `ZOHO_READ_ONLY` still works). It reads leads, contacts, accounts, deals, users and activities, and never creates, updates, converts, transitions, notes, tasks, mails or adds fields in Zoho.
- **Apollo** and **Clay** enrich both new and existing Zoho leads. Results are stored in Sales OS's own database and shown in the console and briefs, never written back to Zoho.
- **Fireflies** provides call intelligence.
- The **Claude API** drafts outreach, writes pre-call briefs and extracts discovery facts.
- A **review console** is where people approve anything that matters.

Nothing customer-facing is sent by Sales OS: approved drafts (email included) are copied by the rep into their own mailbox or app and then marked sent. Approved stage moves, tasks and notes are kept in Sales OS's local overlay, not in Zoho.

## Read-only Zoho and enrichment

- **Zoho:** in read-only mode every mutating adapter method throws `ReadOnlyError` before any HTTP call, and the HTTP layer only lets through `GET` and `POST /coql`. Use a refresh token with read scopes only (docs/zoho-setup.md). `zoho-setup/` is not needed.
- **Local overlay:** anything Sales OS would have written (stage, tasks, notes, activities, converted records) lives in its own store, merged over the Zoho data when read.
- **Enrichment flow** (gradual, never all at once; every lookup costs credits):
  1. **New leads:** the `newLeadsSync` job polls Zoho for leads created since its cursor and queues each one. Its first run only sets the cursor, so the existing leads are not treated as new.
  2. **Existing leads:** the `enrichmentBackfill` job queues a small batch per day (newest first, skipping excluded statuses, converted leads and those attempted within `refreshDays`). Capped new leads are picked up here later.
  3. **On demand:** "Enrich" on the console Leads page or lead detail. Managers and ops can "Force refresh".
  4. Each request reserves a credit per provider, then calls Apollo (people match, synchronous) and Clay (table webhook, result arrives at `POST /webhooks/clay/enrichment`). The merged profile keeps the source and date of every field.
- **Caps** (`config/enrichment.yaml`): hard, per provider, per UTC day and per reason: `newLeadDailyCap` (100), `backfillDailyCap` (50), `onDemandDailyCap` (25). A lead is not re-enriched within `refreshDays`, and never more than once per provider per day, even with force. `GET /api/enrichment/usage` and the Leads page header show today's usage.
- **Env vars:**

  | Variable | Purpose |
  |---|---|
  | `CRM_PROVIDER` | Which CRM is connected. `zoho` (default) is the only one today. |
  | `CRM_READ_ONLY` | `true` (default). Never set `false` unless the business decides Sales OS may write to the CRM. `ZOHO_READ_ONLY` is the older name for the same switch and still works; if both are set they must agree. |
  | `APOLLO_API_KEY` | Enables the Apollo enricher. Empty: Apollo is off. |
  | `CLAY_TABLE_WEBHOOK_URL` | The Clay table's inbound webhook. Empty: Clay is off. `CLAY_TABLE_WEBHOOK_TOKEN` is optional. |
  | `CLAY_WEBHOOK_SECRET` | Clay sends it in `x-clay-secret` when it posts results back. |

  With neither provider configured, the enrichment jobs are off and the Enrich buttons are disabled.

- Spec: [Sales_Operating_System_Developer_Specification.md](Sales_Operating_System_Developer_Specification.md)
- Plan: [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)

## Architecture

```text
Apollo / Clay / Fireflies ─> service (Fastify, TypeScript) ─> Zoho CRM  (system of record)
                                 │        └──────────────> Claude API (drafts, briefs, extraction)
                                 ▼
                    Postgres (events, audit, reviews, DLQ) ── review console (Next.js, Google sign-in)
```

- **`service/`:** webhooks, provider adapters, event handlers (pg-boss queue), scheduled jobs, the review API, `/healthz` and `/metrics`.
- **`console/`:** Next.js 15 (App Router) with NextAuth Google sign-in and a signed proxy to the service (`/sapi/*`). Queues for drafts, discovery facts, stage suggestions, lead quality, handover; manager and ops views.
- **`config/`:** every business rule and Zoho field name.
- **`zoho-setup/`:** the scripted Phase 1 Zoho changes.

More detail is in [docs/architecture.md](docs/architecture.md).

## Quickstart (dev mode: no credentials needed)

With no provider keys set, the service uses fakes for Zoho, Apollo, Fireflies and the LLM, plus the in-memory store.

```bash
npm install
cp .env.example .env          # leave provider keys empty; STORE=memory
npm run dev                   # service on http://localhost:8080
npm run dev -w console        # console on http://localhost:3000 (proxies /sapi/* to the service)
```

The console reads its env from `console/.env.local` (Next.js does not read the root `.env`). For dev-only sign-in, `AUTH_SECRET` is enough:

```bash
# console/.env.local
AUTH_SECRET=<openssl rand -hex 32>
SERVICE_URL=http://localhost:8080
SERVICE_SHARED_SECRET=<same value as the service>
AUTH_GOOGLE_ID=...
AUTH_GOOGLE_SECRET=...
```

Open http://localhost:3000. In development the login page shows a user picker (rep_1, mgr_1, ops_1) that calls the service dev-login through the proxy. It is hidden, and dev-login returns 404, when `NODE_ENV=production`.

### Google sign-in (NextAuth)

1. In the Google Cloud console, open **APIs & Services > OAuth consent screen** and configure it (Internal, if your Workspace allows it).
2. Open **Credentials > Create credentials > OAuth client ID**, type **Web application**.
3. Add the authorized redirect URI `http://localhost:3000/api/auth/callback/google` (and `https://<console-host>/api/auth/callback/google` per deployed environment).
4. Put the client id and secret in `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET`, and set `AUTH_SECRET` (`openssl rand -hex 32`).
5. Set `ALLOWED_EMAIL_DOMAINS` (comma separated, no default, required in production) on the console and the service. Only verified Google emails in those domains can sign in; any other domain gets "Your Google account's domain isn't allowed".
6. Set `OPS_ADMIN_EMAILS` (comma separated) on the service: these bootstrap admins are always ops_admin. Everyone else signs in as a salesperson; admins change roles on the console **Users** page (stored in the Sales OS DB, audited), including pre-assigning a role before someone's first sign-in. `MANAGER_EMAILS` is optional and can be overridden there. Never commit real emails or domains.
7. Set the same `SERVICE_SHARED_SECRET` on the console and the service. Zoho does not decide access: the service only matches the email to a Zoho user (best effort) to know which records a salesperson owns.

## Tests

```bash
npm test                                  # all service tests (vitest)
cd service && npx vitest run test/<area>  # one area
npm run typecheck
```

Tests never call real APIs. Time comes from an injected clock.

## Configuration

| File | Holds | Decisions |
|---|---|---|
| `config/zoho-mapping.yaml` | Module and field API names, picklist values, Blueprint transition ids | D7, D9 |
| `config/icp-rules.yaml` | Hard gates, scoring signals, priority thresholds | D1 |
| `config/routing.yaml` | Segment pools, round-robin, capacity | D10 |
| `config/sla.yaml` | First touch, cadence, stale thresholds, escalation | D2, D8 |
| `config/enrichment.yaml` | Daily credit caps, refresh window, excluded statuses, backfill batch | |
| `config/policy.yaml` | Channels, auto-send (off), extraction review, collision policy, transcript retention, stage evidence, handover checklist | D3, D4, D5, D6, D13, D14 |
| `config/playbook.yaml` | Stage goals, question bank, value propositions | |

**Placeholder decisions.** Values for D1–D14 are placeholders (IMPLEMENTATION_PLAN.md B9) until each one is confirmed. D11 is the hosting choice and D12 is the Zoho data center: both are set through environment variables.

Environment variables are documented in [.env.example](.env.example).

## Deployment

- **Running without Docker:**
  1. Install Node 22+ and Postgres 16.
  2. `npm install`, then `npm run build -w service` and `npm run build -w console`.
  3. Run the migration: `cd service && DATABASE_URL=... node dist/store/postgres/migrate.js`.
  4. Start the service: `cd service && node dist/main.js` (port 8080 by default).
  5. Start the console: `npm run start -w console` (port 3000), with `SERVICE_URL` pointing at the service.
- **Hosting (D11):**
  1. Deploy two Node apps from this repo: the service (`service/`) and the console (`console/`, with `SERVICE_URL` set to the service URL).
  2. Add a Postgres 16 resource.
  3. Set the env secrets.
  4. Set the pre-deploy command to `node dist/store/postgres/migrate.js`.
  5. Set the health check to `/healthz`.

  Run two environments:
  - **Staging,** with `ZOHO_API_DOMAIN` pointed at the Zoho **sandbox**.
  - **Production.**
- **Zoho:** in read-only mode (the default) no Zoho setup is needed: create a read-scoped refresh token (docs/zoho-setup.md). `zoho-setup/` only applies if read-only is ever turned off, and then sandbox first.
  - Sales OS never changes them.

## Safety rails

- **Customer-facing text is always a draft until a person approves it** (§11). `autoSendEnabled: false`. The send path requires an approval id, and a send whose outcome is unknown is never retried automatically.
- **Zoho is read-only.** Two guards: the adapter refuses mutating methods, and its HTTP layer allows only reads. Approved stage moves still require evidence and are recorded locally.
- **Enrichment credits are capped** per provider, per day and per reason.
- **Every local write is audited** (§13), with before and after values, actor and reason (source `overlay` in read-only mode).
- **Everything is idempotent** (§14), with a dead-letter queue and replay.
- **Zoho field names live only in config** (§5).
- **Owned legacy records are never re-routed, and human-entered values are never overwritten** (D13).

## Docs

- [docs/architecture.md](docs/architecture.md): components, data split, event flow, mapping to the spec
- [docs/api-contract.md](docs/api-contract.md): the HTTP API
- [docs/zoho-setup.md](docs/zoho-setup.md): Zoho Phase 1 setup runbook
- [docs/runbook.md](docs/runbook.md): ops procedures and alerts

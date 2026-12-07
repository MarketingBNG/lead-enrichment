# Clay setup

There are three Clay flows. Zoho is **read-only**: none of them writes to Zoho.

1. **Enrichment of Zoho leads** (below): Sales OS pushes a Zoho lead into a Clay table, Clay enriches it and calls back. Results are stored in Sales OS only. Costs Clay credits.
2. **Prospects pushed from Clay** (`/webhooks/clay`, further down): rows for people who are not in Zoho. They go through the existing `lead.enriched` path and, with Zoho read-only, are kept as local Sales OS records (overlay) or parked as a `lead_quality` review. They are never created in Zoho.
3. **Free search of held leads** (`CLAY_API_KEY`, since 7 Dec 2026): Sales OS looks a held lead's contact up by name at the lead's company with Clay's Public API search, and the company record at its domain. No credits; results count against the plan's search-result quota (free 100 / 30 days, paid 1,000,000 / 30 days). A clear decision-maker title releases the lead; a junior one makes the role clear; an in-between one ("Manager") leaves it to a person. New research asks it for every held lead, before People Data Labs; a daily step works through older held leads (`CLAY_DAILY_LEADS` a day) and stops while the quota is below `CLAY_MIN_QUOTA`. Only search is used, never Clay's enrichment functions (`/routines`, credits). Code: `service/src/research/clay.ts`, `clay-daily.ts`, `adapters/clay/search.ts`.

## 0. Public API key (free search)
In Clay: **API and CLI → API keys** → create a key with the Public API scope. Put it in Coolify's environment as `CLAY_API_KEY` (never in chat, code or logs) and redeploy. The lead page's "What we checked before holding" list then shows Clay's answer for each held lead ("their title: ...", "knows the company" or "nothing found").

## 1. Enrichment table (Sales OS → Clay → Sales OS)

### Create the table
1. In Clay, create a table (for example "Sales OS enrichment") and add a source: **Webhook** ("Import data from Webhook"). Copy its URL into `CLAY_TABLE_WEBHOOK_URL`. If you enable the webhook's auth token, put it in `CLAY_TABLE_WEBHOOK_TOKEN` (sent as header `x-clay-webhook-auth`; // VERIFY the header name in the webhook source settings).
2. Sales OS posts one row per request with exactly these columns:
   `zoho_lead_id`, `request_id`, `email`, `first_name`, `last_name`, `company`, `domain`, `linkedin_url`.
3. Add your enrichment columns (person: work email, phone (mobile), job title, seniority, phone, LinkedIn; company: employee count, industry, domain, country, revenue, technologies). Use "Only run if" so empty inputs do not burn credits.
4. Add an **HTTP API** column, run after the enrichments:
   - Method `POST`, URL `https://<sales-os-host>/webhooks/clay/enrichment`
   - Headers: `Content-Type: application/json`, `x-clay-secret: <CLAY_WEBHOOK_SECRET>`
   - Body (map each `{{...}}` with the column picker; omit or leave empty what you don't have):

```json
{
  "request_id": "{{request_id}}",
  "zoho_lead_id": "{{zoho_lead_id}}",
  "title": "{{Job Title}}",
  "seniority": "{{Seniority}}",
  "linkedin_url": "{{LinkedIn URL}}",
  "work_email": "{{Work Email}}",
  "phone": "{{Phone}}",
  "employee_count": "{{Employee Count}}",
  "industry": "{{Industry}}",
  "company_domain": "{{Company Domain}}",
  "company_country": "{{Company Country}}",
  "company_revenue": "{{Annual Revenue}}",
  "technologies": "{{Technologies (comma separated)}}"
}
```

### Callback rules
- Wrong or missing `x-clay-secret` → 401. Unknown `request_id`, or a `zoho_lead_id` that does not match the request → 404.
- The first callback stores the result (`done`, or `not_found` when every field is empty). Later callbacks for the same `request_id` return 200 `{duplicate:true}` and change nothing, so Clay retries are safe.
- Clay is assumed to charge for the table run whether or not it finds data, so the reserved daily credit is kept.
- Requests with no callback stay `requested`; after 3 days they no longer block a new request.

## 2. Prospects pushed from Clay (push into Sales OS)

Clay sends each enriched row to Sales OS using an **HTTP API** action column. Clay sends whatever JSON body you design, so the contract below is defined by Sales OS (parser: `service/src/adapters/clay/mapper.ts`).

## Endpoint

- Method: `POST`
- URL: `https://<your-sales-os-host>/webhooks/clay`
- Headers:
  - `Content-Type: application/json`
  - `x-clay-secret: <CLAY_WEBHOOK_SECRET>`. This is compared in constant time, and a missing or wrong value gets a 401.

## Body template

Paste this into the HTTP API action and replace each `{{...}}` with the matching Clay column (use the `/` column picker). Leave out any key you don't have, or send it as an empty string.

```json
{
  "table": "{{Table Name}}",
  "row_id": "{{Row ID}}",
  "first_name": "{{First Name}}",
  "last_name": "{{Last Name}}",
  "title": "{{Job Title}}",
  "email": "{{Work Email}}",
  "phone": "{{Phone}}",
  "linkedin_url": "{{LinkedIn URL}}",
  "seniority": "{{Seniority}}",
  "company_name": "{{Company Name}}",
  "company_domain": "{{Company Domain}}",
  "industry": "{{Industry}}",
  "employee_count": "{{Employee Count}}",
  "country": "{{Country}}",
  "countries": "{{Countries (comma separated)}}",
  "annual_revenue_usd": "{{Annual Revenue USD}}",
  "enriched_at": "{{Enriched At (ISO 8601)}}",
  "signals": { "hiring": "{{Hiring Signal}}", "funding_stage": "{{Funding Stage}}" }
}
```

Required fields: `table`, `last_name`, `company_name`, and at least one of `row_id`, `email` or `linkedin_url`.

- **Idempotency:** `sourceRecordId` is `table:row_id`. When there is no row id, it is `table:h_<sha256(table + email, or LinkedIn URL)>`. Re-sending the same row is therefore safe.
- Numbers may be sent as strings (`"1,200"`), and `countries` may be a comma-separated string.
- `email` must be a valid address and `linkedin_url` a full URL. Invalid rows get a 400 response listing the errors, and are quarantined.
- `enriched_at` defaults to the time the row was received.

## Clay action settings

- Enable "Only run if" on the columns you need (for example, Company Name is not empty) so incomplete rows don't send.
- Turn on retries. Sales OS dedupes, so a retry never creates a duplicate.
- // VERIFY the current Clay UI labels: https://university.clay.com/docs/http-api-integration-overview

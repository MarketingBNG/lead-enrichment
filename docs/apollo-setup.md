# Apollo setup (pull)

- `APOLLO_API_KEY`: an Apollo API key (a master key is needed for the search endpoints). It is sent as the `x-api-key` header.
- `APOLLO_BASE_URL`: defaults to `https://api.apollo.io`.

## What it calls
- Default: `POST /api/v1/mixed_people/api_search` (People API Search), filtered by `person_titles`, `organization_locations` and any saved-search filters in `query.savedSearch`. Results are paged with `page` and `per_page` (at most 100), and the cursor is the page number.
- When `query.listId` is set: `POST /api/v1/contacts/search` with `contact_label_ids: [listId]`. This lists your team's saved contacts.

Docs: https://docs.apollo.io/reference/people-api-search and https://docs.apollo.io/reference/search-for-contacts. // VERIFY the parameter names.

## Credits: no reveals
People API Search **does not return emails or phone numbers and does not consume credits** (per Apollo docs). This adapter **never** calls `people/match` or `people/bulk_match`, and never sends `reveal_personal_emails` or `reveal_phone_number`. Leads from Apollo search may therefore arrive without an email. Placeholder emails such as `email_not_unlocked@...` are dropped. Email reveal would consume credits, so it needs an explicit, separately configured option, which is not built yet.

## Idempotency
`sourceRecordId` is the Apollo person id, and `enrichedAt` comes from `updated_at`, falling back to the clock. The ingest handler keys on `apollo:{person_id}:{updated_at}`.

---

# Apollo enrichment (People Match) — costs credits

Enriches existing and new **Zoho leads**. Results are stored in Sales OS (`enrichments` table) and shown in the console and briefs. **Nothing is written to Zoho.** Code: `service/src/adapters/apollo/enrich.ts`.

- Endpoint: `POST {APOLLO_BASE_URL}/api/v1/people/match`, header `x-api-key`. Docs: https://docs.apollo.io/reference/people-enrichment (checked 2026-11; // VERIFY param placement: Apollo lists them as query params, we send a JSON body).
- Identifier order: `email`, else `linkedin_url`, else `first_name` + `last_name` + `domain` (from the lead's Website) or `organization_name`. A lead with none of these is `not_found` without a call.
- `reveal_personal_emails` and `reveal_phone_number` are **false** by default (`config/enrichment.yaml` → `apollo.revealPersonalEmails`, `apollo.revealPhone`). Phone reveal also needs a `webhook_url` and costs about 8 credits per mobile, so it is not wired.
- Stored fields: title, seniority, linkedinUrl, phone, employeeCount, industry, companyDomain, companyCountry, companyRevenue, technologies, plus `raw` (server-side only).

## Credits and caps
- Hard caps per provider, per UTC day, per reason: `newLeadDailyCap` (100), `backfillDailyCap` (50), `onDemandDailyCap` (25). A credit is reserved atomically **before** the call; over the cap nothing is called.
- **Assumption:** Apollo charges 0 credits when it returns no credit-consuming data (documented: "If no credit-consuming data is found, the request costs 0 credits"). So `person: null` or `match_confidence: none` → `not_found` and the reserved credit is released. Any other failure keeps the credit (the call may have been billed). 429/5xx are retried by the dispatcher without a second reservation.
- One request per provider, lead and UTC day (`request_key` UNIQUE). Leads attempted within `refreshDays` (90) are skipped; managers/ops may force from the console.

## Legacy search pull
The People Search pull above (`apolloPoll`) is now **off by default** (`apollo.searchPullEnabled: false`).

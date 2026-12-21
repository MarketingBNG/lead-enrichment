# Lead tracker (department head view)

Console: **Team report → Lead tracker** (managers and ops admins; a manager sees only their department).
API: `GET /api/lead-tracker?days=7|30|90` (per salesperson + per lead) and `GET /api/lead-tracker/:id` (one lead's full flow).

Read-only. It sends nothing, writes nothing to Zoho / the dialer / Fireflies / WhatsApp, and needs no new credentials or settings.

## Already in Sales OS (reused, not rebuilt)

| Requested | Existing feature |
|---|---|
| Calls per lead with notes, result, recording (dialer -> Zoho) | Lead page `LeadCallsCard` (`GET /leads/:id/calls`); the tracker panel embeds it. |
| Salesperson actions per lead | Lead page `ActivityCard` (`GET /activity?lead=`); embedded in the panel. |
| Avg time to first call, calls in time, misses per rep | Team report → Speed to lead, and Sales (`/sales-report`). |
| Conversions / won value per rep | Team report → Sales. |
| Open leads, untouched, follow-ups due per owner | Team report → Pipeline / Allocation workload (`/owner-workload`). |
| Status history | Lead page `StatusHistoryCard`. |
| Fireflies -> discovery facts review | `call.completed` handler + Reviews queue. |
| Marking email / WhatsApp sent | Outreach "mark sent" (`/outreach/:id/mark-sent`). |

## Added (missing before)

- One flow per lead: assigned -> called -> email after call (with delay) -> follow-ups / WhatsApp -> Fireflies meeting -> quote -> status, each step done / none recorded / unknown with its source.
- Dialer-reported calls not yet in the Zoho log (shown only when Zoho lacks them).
- Fireflies meeting notes per lead (new optional `conversations.forRecord`; meetings were stored but could not be listed by lead).
- Class and ability-to-pay facts together (allocation tier / research gate, research revenue with basis, Fireflies budget signal, Zoho category).
- Per-salesperson counts that did not exist: leads called vs not, leads with an email after the call, WhatsApp / email marked sent, quotes and quoted value, status mix; per-lead table.

## Where each fact comes from

| Shown | Source (existing integration) |
|---|---|
| Salesperson, status, open follow-up task, quote | Zoho CRM (lead mirror, read-only). Quote = amount of the Deal the lead became (amounts ≤ 1 are Zoho placeholders and ignored). |
| Calls, call notes, recordings | Calls logged in Zoho on the lead (the dialer at calls.usaindiacfo.com logs there), plus calls Sales OS allocation received from the dialer / console. A dialer copy within 2 minutes of a Zoho call is the same call. |
| Email after call, WhatsApp, follow-ups | Zoho activities and messages marked sent in Sales OS. Delay = first email at/after the first outgoing call. |
| Meeting notes | Fireflies meetings Sales OS linked to the lead (summary, action items, transcript link, budget signal). |
| Class / tier | Sales OS allocation tier, else the research gate priority. |
| Ability to pay | Research revenue figure (with "stated" / "estimated" basis), business stage, Fireflies budget signal, Zoho client category. No verdict is computed. |
| Salesperson actions | Sales OS activity log for the lead. |

Anything not found is shown as **Unknown** or **None recorded** and listed under "Missing or unknown". Nothing is inferred.

## Gaps for review (not built, need a decision or details)

1. **WhatsApp**: Sales OS has no WhatsApp integration. Only WhatsApp messages logged in Zoho or marked sent in Sales OS are counted. A WhatsApp Business API / provider connection would be needed to see real sends; no credentials were created.
2. **Email**: no mailbox integration. Emails sent from Gmail/Outlook and not logged in Zoho are invisible.
3. **Quotes before conversion**: no Zoho field Sales OS reads holds a quoted amount for an unconverted lead. If quotes live in a Zoho lead field, Zoho Quotes, or the dialer, name the field and it can be added to the mapping.
4. **calls.usaindiacfo.com**: read indirectly (Zoho call log + allocation call events). If the dialer has its own call-history API, its address and read-only token are needed.
5. **Overview counts**: the overview table counts Sales OS "marked sent" messages only (one cheap query); the lead detail also includes Zoho activities.
6. **Postgres**: `conversations.forRecord` filters on `linked_type, linked_id` without an index; fine at current volume, add an index if the table grows.

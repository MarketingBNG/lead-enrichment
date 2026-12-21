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
| Email after call, WhatsApp, follow-ups | Messages marked sent in Sales OS, plus connected-mailbox email (see below). Zoho's activity read covers Calls and Tasks only: Zoho's own email records are **not** read. |
| Meeting notes | Fireflies meetings Sales OS linked to the lead (summary, action items, transcript link, budget signal). |
| Class / tier | Sales OS allocation tier, else the research gate priority. |
| Ability to pay | Research revenue figure (with "stated" / "estimated" basis), business stage, Fireflies budget signal, Zoho client category. No verdict is computed. |
| Salesperson actions | Sales OS activity log for the lead. |

Anything not found is shown as **Unknown** or **None recorded** and listed under "Missing or unknown". Nothing is inferred.

## Gaps for review (not built, need a decision or details)

1. **WhatsApp**: Sales OS has no WhatsApp integration. Only WhatsApp messages logged in Zoho or marked sent in Sales OS are counted. A WhatsApp Business API / provider connection would be needed to see real sends; no credentials were created.
2. **Email**: mailbox support is built (read-only, below) but no real provider adapter or account is connected yet.
3. **Quotes before conversion**: no Zoho field Sales OS reads holds a quoted amount for an unconverted lead. If quotes live in a Zoho lead field, Zoho Quotes, or the dialer, name the field and it can be added to the mapping.
4. **calls.usaindiacfo.com**: read indirectly (Zoho call log + allocation call events). If the dialer has its own call-history API, its address and read-only token are needed.
5. **Overview counts**: marked-sent messages plus connected-mailbox email (both cheap reads).
6. **Postgres**: `conversations.forRecord` filters on `linked_type, linked_id` without an index; fine at current volume, add an index if the table grows.

## Connected-mailbox email (read-only)

**What existed and is reused:** email → lead matching (`crm.findByEmails`, also used by Fireflies linking and sends), salesperson
matching by email (allocation reps / CRM users, as `repForOwner`), the poll-job pattern (`firefliesPoll`), the kv store,
"marked sent" outreach. The Zoho `email-received` webhook (replies) is unchanged; it is not stored per lead, so it is not shown.

**What was added**
- `MailboxPort` (ports): one method, `listMessages(since, cursor, limit)`, metadata only (ids, Message-ID, mailbox, from/to/cc,
  time + whether the time is the provider's own, subject). No send method. `FakeMailbox` for tests/dev. `deps.mailbox` is optional.
- `mailboxSync` job (services/mail-log.ts, every 10 min; **off when no mailbox is connected**, so today nothing changes).
  - Lead: exact, case-insensitive match of the other party's address to exactly one lead. Two or more leads → *ambiguous*,
    no lead → *unmatched*; neither is attributed (only counted). Internal mail (our own people) is ignored. Bodies are never read.
  - Salesperson: the mailbox owner (rep email in Allocation, else CRM user email); unknown mailbox → shown by address.
  - Dedupe: RFC Message-ID (same email in two mailboxes, re-reads); a "marked sent" entry 5 min before to 60 min after a
    mailbox email to the same lead is the same send (shown once, "also marked sent").
  - Stored in kv: `mail:lead:<id>` (≤300) and `mail:month:<IST yyyy-mm>` (≤50,000), `mailbox:since`, `mailbox:stats`.
- Timing: "email after call" from a mailbox is **reliable** only if the time is the provider's own and it is after the call
  ended (start + duration; with no duration, ≥10 min after the start). Otherwise it is **unknown**. Marked-sent times are
  shown as **approximate** (time the rep clicked).

**Needed to connect a real mailbox (not done; needs a decision)**
- Provider: Google Workspace (Gmail API) or Microsoft 365 (Graph), whichever the sales team's mail is on; an adapter
  implementing `MailboxPort` (~100 lines) then set `deps.mailbox` in `container.ts`.
- Google: a service account with domain-wide delegation, scope `https://www.googleapis.com/auth/gmail.metadata` (headers only,
  no bodies), limited to the salespeople's mailboxes; granted by a Workspace super admin. Use `internalDate` (server time) and
  the `Message-ID` header. Microsoft: app registration with application permission `Mail.ReadBasic.All` (admin consent) and an
  Exchange application access policy restricting it to the sales mailboxes; use `sentDateTime` / `internetMessageId`.
- Config: which mailboxes to read (the reps' emails in Allocation are enough for salesperson matching), credentials as secrets.
- Alternative without a new mail connection: Zoho's own Emails related list (if mail is synced into Zoho) needs the Zoho
  scope `ZohoCRM.modules.emails.READ`, a change to the Zoho OAuth grant; Message-ID dedupe already allows combining it.

**Unverified:** no real provider or account was used; Postgres-backed kv with large monthly lists; behaviour with very large
mailboxes (one run reads ≤5,000 messages and resumes next run); lead emails held only in a secondary Zoho email field are not matched.

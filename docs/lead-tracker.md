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

**Optional Gmail adapter (built, NOT connected, provider NOT confirmed)**

Evidence for Google Workspace is indirect: staff sign in to the console with Google limited to the company domain
(`console/src/auth.ts`, README "Internal, if your Workspace allows it"). That does not prove every sales mailbox is in Gmail.
Confirm the domain's MX records point to Google and that each salesperson's address is a Workspace mailbox before connecting.

- Code: `service/src/adapters/gmail/index.ts` (no new dependency; JWT signed with `node:crypto`). Used only when
  `MAILBOX_PROVIDER=gmail` **and** `GMAIL_SERVICE_ACCOUNT_JSON` **and** `GMAIL_MAILBOXES` are set; otherwise no mailbox and the
  sync job is off. Default `MAILBOX_PROVIDER=none`.
- Calls: `users.getProfile`, `users.history.list` (messageAdded), `users.messages.list`, `users.messages.get?format=metadata`
  with headers From, To, Cc, Message-ID only (no Subject, no body). All GET. No send / modify / delete exists.

*Authorization model (exact)*
- Google Cloud project with the Gmail API enabled; a **service account with a JSON key** (the adapter does not support keyless
  federation). An org policy blocking key creation (`iam.disableServiceAccountKeyCreation`) would have to be decided by an admin.
- **Domain-wide delegation is required**: a Workspace super admin authorises the service account's client ID in Admin console
  (Security → Access and data control → API controls → Domain-wide delegation) for exactly
  `https://www.googleapis.com/auth/gmail.metadata`. Google notes propagation can take up to 24 hours.
- One token per mailbox: JWT (RS256) with `iss` = service account, `sub` = the salesperson's address, `scope` = gmail.metadata,
  `aud` = `https://oauth2.googleapis.com/token`, `exp` ≤ 1 h; grant `urn:ietf:params:oauth:grant-type:jwt-bearer`.
- Risk to weigh: delegation lets the key read metadata of **any** mailbox in the domain; `GMAIL_MAILBOXES` limits what Sales OS
  asks for, Google does not enforce it. Treat the key as a high-value secret (secret store only, rotate, never in git/chat/logs).
- `gmail.metadata` is a Google *restricted* scope. Google's restricted-scope verification / security assessment targets apps used
  by other organisations' users; whether it applies to an internal delegated service account was **not confirmed**: check with
  the Workspace admin / Google before connecting.

*Sync, limits and cost*
- Per mailbox: first a **full scan**, then **partial sync** from the saved `historyId` (Google's recommended pattern). An
  expired history id (404; Google keeps history "typically at least one week", possibly much less) sends only that mailbox back
  to a full scan.
- Initial-sync boundary: the full scan takes `getProfile`'s historyId *before* listing, carries it in the cursor across capped
  runs, and saves it only after the scan is filed. Mail added during the scan is read by the first partial sync (duplicates
  deduped). Checkpoints are saved only after their mail is filed (`commit`), so a crash re-reads instead of skipping.
- `messages.list` cannot filter by date with gmail.metadata (`q` is refused) and Google does not document its order, so a full
  scan **reads the whole mailbox** (no early stop): headers for every listed id, ≈ 20 units per message (get 20 + list 5 per 100).
  E.g. 50,000 messages ≈ 1,000,000 units ≈ 3.5 h of paced reads over ~25 runs: bounded and resumable, not fast. Older mail is
  examined but not kept.
- **Coverage is shown, not hidden**: each mailbox is `not_started`, `scanning` (with messages examined), `complete` (set only
  when its checkpoint is committed after filing) or `failed` (with the reason). While any mailbox is not complete the tracker
  says "Email coverage is partial", rep counts show "≥", and a missing email is **Unknown (mail still being read)**, never
  "None recorded". Kept in kv `gmail:coverage:<mailbox>`.
- Bounds: ≤100 header reads per adapter call, ≤20 calls per run (≈2,000 reads), reads paced 250 ms apart (≤240/min ≈ 4,800
  units/min, under Google's 6,000 units / user / minute). Progress is saved after every page (`mailbox:pass`).
- Partial sync is cheap: `history.list` 2 units per page + 20 per new message.
- Isolation: a mailbox that fails (not delegated, token refused) is skipped for the pass and listed in `mailbox:stats.problems`;
  a rate limit keeps what was already read. Other mailboxes are unaffected.

*Deliberately not read*
- Mail older than `since`: 30 days before the first connection; after an expired history id, mail before the last completed pass.
- Spam and Trash; message bodies and subjects; mail added with an `internalDate` before `since` (imports / migrations).
- **Covered interval per mailbox** (`coveredFrom` → `coveredTo`): a first read keeps 30 days back from when *that mailbox* is
  first read (a mailbox added later gets its own 30 days); `coveredTo` is when it was last read up to. After an expired history
  id the full read restarts 15 min before the old `coveredTo`, so the interval stays unbroken. The tracker uses the interval
  every mailbox shares: the latest start and the earliest end.
- **Absence is "none" only inside verified coverage**: every mailbox complete *and* verified, and the time that matters (the
  lead's first call, else its start; for the overview, the view's start) between `coveredFrom` and `coveredTo`. Otherwise it is
  **unknown**: views longer than the coverage (e.g. 60 days) are flagged, leads called earlier show unknown, rep counts show
  "≥". A lead called after `coveredTo` is unknown ("not read yet"); inside coverage it says "none as of `coveredTo`". The
  overview warns when the last read is over an hour old.
- **Snapshot check**: Google does not document whether list page tokens survive deletions. Each full read ends with a history
  check from its start for deletions and Trash / Spam moves. Any churn, or a check that cannot run (history expired, more than
  20 pages of changes), marks the mailbox **unverified**: its absence of email is unknown. A test with offset-style tokens
  reproduces the risk: a deletion between pages skips an older in-window email; the mailbox is then flagged, not shown as "none".
- **Irreducible limits** (without `q`, i.e. with gmail.metadata only): a full read cannot take an atomic snapshot, so a busy
  mailbox may never get a verified full read; it stays "unverified" (honest, but less useful). Mail before the first 30 days is
  never read. The upper edge is always "as of the last read". New mail after a read is caught by history (by id, not position).

*Stored per email (kv):* lead id, time, time source, direction, mailbox, salesperson, a hashed dedupe key. No subject, no
addresses, no body. Plus per mailbox its historyId (`gmail:history:<mailbox>`).

*Least privilege: per-user consent vs domain-wide delegation* (only delegation is implemented)

| | Per-user OAuth consent | Domain-wide delegation (implemented) |
|---|---|---|
| Who grants | Each salesperson, for their own mailbox | One Workspace super admin, for the whole domain |
| What the credential can reach | Only mailboxes whose owner consented | Metadata of **any** mailbox in the domain (Sales OS limits itself to `GMAIL_MAILBOXES`; Google does not) |
| Secret held by Sales OS | One refresh token per salesperson | One service account key |
| Revocation | Per person (their Google account) or by admin | Admin removes the client ID, or the key is deleted |
| Coverage risk | A person who never consents, leaves, or whose token is revoked is not read (shown as not started / failed) | None per person; all or nothing |
| Extra work | A console "Connect my mailbox" flow, an OAuth client (Internal), encrypted token storage; not built | Admin setup only |
| Review | An Internal OAuth client is limited to the organisation; whether restricted-scope verification applies was not confirmed | Same open question |

Per-user consent is the least-privilege option (blast radius = consenting mailboxes; no impersonation power). Delegation is
simpler to run but one leaked key exposes every mailbox's metadata. The adapter's token step is the only part that would change.

**Per-user consent (`MAILBOX_PROVIDER=gmail_oauth`): built, off by default, never connected**

Salespeople use Gmail (confirmed). Each salesperson connects their own mailbox at `/mailbox` ("Connect my Gmail"); only
connected mailboxes are read. Code: `service/src/services/mailbox-connect.ts`, `service/src/adapters/gmail/oauth.ts`,
`service/src/http/routes/mailbox.ts`, `console/src/views/Mailbox.tsx`. The Gmail adapter and the coverage rules above are shared.

- Scope: `https://www.googleapis.com/auth/gmail.metadata` only, nothing else (no `openid` / `email`: the account is identified
  with Gmail `getProfile`, which this scope allows). `access_type=offline`, `prompt=consent`, `include_granted_scopes=false`,
  `login_hint` = the user's address, `hd` = the domain when there is one.
- Security: start only for the signed-in user's own address (an allocation rep or CRM user in `MAILBOX_ALLOWED_DOMAINS`);
  random `state`, stored hashed, single use, 10 minutes, bound to that user (a stolen or replayed link is refused and burned);
  PKCE S256; the callback must come from the same signed-in user; the granted scope must be exactly gmail.metadata (granular
  consent); the consenting Google account must be the user's own address. Any failure revokes what Google issued and stores nothing.
- Tokens: only the refresh token is kept, AES-256-GCM with `MAILBOX_TOKEN_KEY` and the mailbox as associated data (a copied
  ciphertext cannot be used for another mailbox). Access tokens are in memory only. No token, code or state is returned,
  logged or written to the activity log (those routes log no body).
- Refresh refused (`invalid_grant`: revoked in the Google account, expired, password change, admin action): the grant is deleted,
  the mailbox drops out and shows "not connected"; the others go on. Disconnect (own, or a manager / ops admin for someone else)
  revokes at Google (best effort), deletes the grant and the history checkpoint (a reconnect reads in full). Salespeople who never
  connected show "not connected", so the tracker's email coverage stays partial, never "none".
- Retention: email metadata already filed under leads is kept after a disconnect (decide whether to purge it).
- **Revocation is wider than the mailbox** (Google web-server guide, "Revoking a token"): a revoke removes *every* scope that
  person granted to the Google Cloud project and invalidates their tokens for *all* of the project's OAuth clients. It affects
  only that person. Modelled and disclosed:
  - Disconnect revokes and says so ("This removed all of this person's access grants to the Google Cloud project…"); with
    `MAILBOX_REVOKE_ON_DISCONNECT=false` it only deletes the grant in Sales OS and says it stays in the Google account.
  - Reconnect does **not** revoke the old grant (it would revoke the new one too); the old one is discarded.
  - A refused callback revokes what Google issued; if that was the person's own account and they were connected, their existing
    connection is revoked too and shown as "not connected" with the reason.
  - **Use a dedicated Google Cloud project** holding only the mailbox OAuth client. If it shares a project with the console's
    Google sign-in client (`AUTH_GOOGLE_ID`), a mailbox revoke also removes that person's sign-in grant (they would see Google's
    consent again at next sign-in); Sales OS warns at start-up when the two client ids share a project number. No project was created.

*Google's requirements for gmail.metadata (a restricted scope), from Google's pages*
- Restricted-scope apps need verification "unless your app's use qualifies for an exception". One listed exception is
  **Internal use only**: used only by people in your own Google Workspace organisation, with the OAuth consent screen's user
  type **Internal** ("your app might need approval from an organization administrator"). Unverified-app 100-user cap and the
  "unverified app" screen apply to External apps; Google's unverified-apps page lists Internal apps as not needing verification.
- **Not confirmed**: whether Internal apps are also exempt from the CASA security assessment that applies to apps that "store or
  transmit restricted scope data on servers". Sales OS stores Gmail metadata (times, directions) on its server; confirm with
  Google / the Workspace admin before production use.
- Workspace admin controls: an admin can set the OAuth app to Trusted, Limited, Specific Google data or Blocked. If Gmail is a
  restricted service (or its high-risk scopes are restricted) in Admin console, only apps set to Trusted / Specific data can get
  Gmail scopes; set this app to **Specific Google data → gmail.metadata** (narrower than Trusted).
- Not confirmed on Google's web-server page: PKCE parameters (`code_challenge`, `code_verifier`) and `hd`. PKCE is sent as defence
  in depth; if Google rejected it the flow would fail at code exchange (test it in staging). `hd` is only a hint: the account check
  after consent is what enforces the domain. Refresh-token lifetime rules beyond revoke / expiry (6 months unused, password change,
  7-day limit in Testing status) were not confirmed on the pages read; any of them surfaces as `invalid_grant` -> "not connected".

*Delegation vs per-user consent*: see the table above. Per-user consent is the least-privilege choice: no credential that can read
every mailbox, per-person revocation, and nothing read without the owner's consent. Its costs: each person must connect (and
reconnect after a revoke), refresh tokens must be protected (`MAILBOX_TOKEN_KEY`), and coverage depends on everyone connecting.

**To connect it (nothing done)**
1. Workspace admin + a **dedicated** Google Cloud project owned by the organisation (not the console sign-in project): enable the Gmail API; OAuth consent screen user type
   **Internal**, app name "Sales OS", scope gmail.metadata only.
2. Create an OAuth client, type Web application, authorised redirect URI `https://<console host>/mailbox/callback` (e.g.
   `https://leads.usaindiacfo.us/mailbox/callback` if that is the console).
3. In Admin console → Security → API controls → App access control: configure the client as **Specific Google data:
   gmail.metadata** (or Trusted) if Gmail is restricted; confirm the CASA question.
4. Secrets in Coolify (never in git or chat): `GMAIL_OAUTH_CLIENT_ID`, `GMAIL_OAUTH_CLIENT_SECRET`, `GMAIL_OAUTH_REDIRECT_URI`,
   `MAILBOX_TOKEN_KEY` (`openssl rand -base64 32`), `MAILBOX_ALLOWED_DOMAINS=usaindiacfo.com`, `MAILBOX_PROVIDER=gmail_oauth`;
   optionally `AUTH_GOOGLE_ID` (the console's sign-in client id) so a shared project is warned about.
   Fill in each salesperson's email under Allocation.
5. Staging first: one salesperson connects at `/mailbox` (Google returns to `/mailbox/callback`); check the code exchange works (PKCE), the tracker shows their coverage,
   disconnect revokes. Then the others connect; the tracker stays "partial" until all have.

**Needed to connect a real mailbox (not done; needs a decision)**
- Provider decision: Gmail is implemented (above) but optional; Microsoft 365 (Graph) would need its own adapter behind the same port.
- Google: a service account with domain-wide delegation, scope `https://www.googleapis.com/auth/gmail.metadata` (headers only,
  no bodies), limited to the salespeople's mailboxes; granted by a Workspace super admin. Use `internalDate` (server time) and
  the `Message-ID` header. Microsoft: app registration with application permission `Mail.ReadBasic.All` (admin consent) and an
  Exchange application access policy restricting it to the sales mailboxes; use `sentDateTime` / `internetMessageId`.
- Config: which mailboxes to read (the reps' emails in Allocation are enough for salesperson matching), credentials as secrets.
- Alternative without a new mail connection: Zoho's own Emails related list (if mail is synced into Zoho) needs the Zoho
  scope `ZohoCRM.modules.emails.READ`, a change to the Zoho OAuth grant; Message-ID dedupe already allows combining it.

**Unverified:** no real provider or account was used; Postgres-backed kv with large monthly lists; behaviour with very large
mailboxes (one run reads ≤5,000 messages and resumes next run); lead emails held only in a secondary Zoho email field are not matched.

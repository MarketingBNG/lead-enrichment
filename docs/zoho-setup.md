# Zoho CRM setup (Phase 1): runbook

> **NOT required in read-only mode (the default).** With `ZOHO_READ_ONLY=true`, Sales OS never creates, updates, converts or transitions anything in Zoho, never adds notes or tasks, never sends mail through Zoho and never creates fields. It only reads leads, contacts, accounts, deals, users and activities. Enrichment, statuses, stages, tasks, notes and activities that Sales OS produces are kept in its own store (the local overlay) and shown in the console and briefs. Do **not** run `zoho-setup/apply.ts` in this mode. The steps below apply only if the team later decides to let Sales OS write to Zoho (`ZOHO_READ_ONLY=false`).
>
> Read-only mode still needs an OAuth client (section 1), but only with read scopes: `ZohoCRM.modules.READ`, `ZohoCRM.coql.READ`, `ZohoCRM.users.READ` and `ZohoCRM.settings.READ`.
>
> Planned custom fields that do not exist yet (marked `# NEW` in `config/zoho-mapping.yaml`) are detected from Zoho field metadata (`GET /settings/fields`) before the first read and left out of every query. They are never created.

This runbook prepares Zoho CRM for Sales OS. Do every step in the **sandbox first**, test it there, and only then deploy to production.

> Phase 1 changes are additive only: new fields, new picklist values, a new module, a Blueprint scoped to `Sales_OS_Managed = true`, and rules scoped the same way. **No legacy record is touched until Phase 6** (legacy remap, IMPLEMENTATION_PLAN.md B7), and that remap needs the user's confirmation first. Do not delete, rename or re-order existing fields, picklist values or stages.

Field API names come only from `config/zoho-mapping.yaml` (spec §5). If Zoho assigns a different API name than the one planned (for example `Sales_OS_Managed1`), update the mapping file. Do not change any code.

## 0. Create the sandbox

1. Setup → Data Administration → **Sandbox** → New Sandbox. Choose a configuration-only sandbox. A small data sample is optional.
2. Note the sandbox API domain (for example `https://sandbox.zohoapis.com`; it is per data center; D12, VERIFY). Staging always uses this domain.
3. Create test users for the salesperson, manager and ops-admin roles.

## 1. OAuth client and scopes (least privilege)

Create **two** credentials in the [Zoho API Console](https://api-console.zoho.com) for the right data center:

| Credential | Type | Scopes | Used by |
|---|---|---|---|
| Setup | Self Client | `ZohoCRM.settings.fields.ALL`, `ZohoCRM.settings.modules.ALL`, `ZohoCRM.settings.READ` | `zoho-setup/apply.ts` only. Revoke the token after setup. |
| Service | Server-based client, redirect `${PUBLIC_BASE_URL}/auth/callback` | `ZohoCRM.modules.leads.ALL`, `ZohoCRM.modules.contacts.ALL`, `ZohoCRM.modules.accounts.ALL`, `ZohoCRM.modules.deals.ALL`, `ZohoCRM.modules.tasks.ALL`, `ZohoCRM.modules.events.READ`, `ZohoCRM.modules.notes.CREATE`, `ZohoCRM.modules.calls.CREATE`, `ZohoCRM.modules.custom.ALL` (Conversations), `ZohoCRM.send_mail.all.CREATE`, `ZohoCRM.settings.fields.READ`, `ZohoCRM.settings.blueprint.ALL` (VERIFY), `ZohoCRM.users.READ`, `ZohoCRM.coql.READ`, `ZohoCRM.org.READ`; sign-in uses `AaaServer.profile.READ` | The running service and console sign-in |

- Generate the refresh token (`access_type=offline`) and store it as a secret: `ZOHO_REFRESH_TOKEN` in Coolify. It never goes into git.
- Generate separate credentials for the sandbox and for production.

## 2. Fields, picklist values and the Conversations module (scripted)

```bash
npx tsx zoho-setup/apply.ts                                   # dry run: prints the plan
# --apply is refused unless ZOHO_READ_ONLY=false is set explicitly (Sales OS is read-only by requirement).
ZOHO_API_DOMAIN=https://sandbox.zohoapis.com \
ZOHO_CLIENT_ID=... ZOHO_CLIENT_SECRET=... ZOHO_REFRESH_TOKEN=... \
  npx tsx zoho-setup/apply.ts --apply --sandbox-confirmed      # sandbox
```

- The script reads `zoho-setup/fields.json`, runs a GET before each create, skips anything that already exists, and never deletes or renames anything. Re-running it is safe.
- If it reports a failure for `Deals.Stage` (a system picklist) or for the custom module (some editions require the UI), do that part by hand:
  - **Lead_Status:** add New / Enriched, Assigned, Engaged, Nurture and Disqualified.
  - **Stage:** add Discovery, Demo / Presentation, Proposal and Negotiation (step 4 covers probability and order).
  - **Conversations module:** Setup → Modules → Create. Fields: Provider_Ref (unique), Meeting_Time, Summary, Confidence, Deal (lookup), Lead (lookup). It holds summaries and references only; raw transcripts stay in Fireflies (D6).
- Add the new fields to the Leads and Deals page layouts, in a "Sales OS" section.
- Make `Sales_OS_Managed`, `Source_Record_Id` and `Enrichment_Source` read-only for the salesperson profile (field-level security).

## 3. Lead-conversion field mapping

Setup → Modules → Leads → **Lead Conversion Mapping**. Map these fields:

| Lead field | Contact | Deal |
|---|---|---|
| Sales_OS_Managed | Sales_OS_Managed | Sales_OS_Managed |
| Source_Record_Id | Source_Record_Id | Source_Record_Id |
| Enrichment_Source | Enrichment_Source | Enrichment_Source |
| Next_Action | | Next_Action |
| Next_Action_At | | Next_Action_At |

Without this mapping, a converted Deal loses the flag, and the Blueprint never governs it. **Test:** convert a sandbox Lead that has `Sales_OS_Managed = true`, then check the new Deal. VERIFY that the Blueprint applies to a Deal created by conversion (IMPLEMENTATION_PLAN.md B10).

## 4. Deal stages

- Order: Discovery → Qualified Deal → Demo / Presentation → Proposal → Negotiation → Commercials Accepted (Won) | Deal Lost → Project In Progress → Project Completed → Deal Complete.
- Set probability and forecast type for each new stage (suggested: 10, 25, 40, 60, 75). Commercials Accepted is Closed Won; Deal Lost is Closed Lost.
- The final stage names are decision D9. If they change, change `stageValues` in `config/zoho-mapping.yaml` to match.

## 5. Deals Blueprint (AC7, AC8)

Setup → Process Management → **Blueprint** → New. Module **Deals**, layout Standard, field **Stage**.

- **Criteria:** `Sales_OS_Managed = true`. Legacy deals stay outside it.
- **States:** every stage in step 4.
- **Transitions and mandatory fields.** These come from `stageEvidence` in `config/policy.yaml`. Add each field to the "During" part of the transition into the stage:

| Into stage | Mandatory fields |
|---|---|
| Discovery | Problem_Statement, Stakeholders |
| Qualified Deal | Problem_Statement, Use_Case, Buying_Timeline_Bucket, Budget_Signal, Next_Action_At |
| Demo / Presentation | Stage_Evidence, Next_Action_At |
| Proposal | Amount, Stage_Evidence, Next_Action_At |
| Negotiation | Amount, Stage_Evidence, Next_Action_At |
| Commercials Accepted | Amount, Stage_Evidence |
| Deal Lost (from any open stage) | **Reason_For_Loss__s** |
| Project In Progress (from Commercials Accepted) | Handover_Status = Confirmed, Handover_Owner |

- Allow Deal Lost from every open stage. Add the delivery transitions (Project In Progress → Project Completed → Deal Complete) with no extra fields.
- Transition owners: the Deal owner and the manager role. The Sales OS integration user also needs to be allowed to run every transition, because the console performs transitions after a human approves them.
- Publish the Blueprint in the sandbox.
- **Record the transition ids.** For a test Deal, call `GET /crm/{v}/Deals/{id}/actions/blueprint` (VERIFY the version) and copy each transition's `id` into `blueprint.transitionIds` in `config/zoho-mapping.yaml`, keyed by the canonical stage it moves into, for example `{ discovery: "...", qualified_opportunity: "...", lost: "..." }`. Ids differ between the sandbox and production, so keep a separate mapping file per environment (`CONFIG_DIR`).
- **Test (AC7 and AC8):** try each transition without its fields. It must be blocked, and Lost must be blocked without a reason.

## 6. Leads validation rule (next-action backstop, §10)

Setup → Modules → Leads → Validation Rules → New:
- **Condition:** `Sales_OS_Managed = true` AND `Lead_Status` in (Assigned, Contacted, Engaged, Qualified) AND `Next_Action_At` is empty.
- **Message:** "Sales OS: an active lead needs a Next Action At date."

Add the same rule on Deals: `Sales_OS_Managed = true` AND Stage is an open sales stage AND `Next_Action_At` is empty.

## 7. Workflow rules with webhooks

Create one webhook per event under Setup → Automation → Actions → **Webhooks**.
- **URL:** `${PUBLIC_BASE_URL}/webhooks/zoho/<event>?token=${ZOHO_WEBHOOK_TOKEN}`
- **Method:** POST, body as form-data or JSON, carrying the record id and the fields listed below.

Then attach each webhook to a workflow rule. Each rule's condition includes `Sales_OS_Managed = true`, except meeting-created and email-received.

| Event path | Module | When | Body parameters |
|---|---|---|---|
| `owner-changed` | Leads and Deals | Field update: Owner | id, module, Owner id, Modified_Time |
| `stage-changed` | Deals | Field update: Stage | id, Stage, Reason_For_Loss__s, Modified_Time |
| `meeting-created` | Events (Meetings) | Create | id, What_Id, Who_Id, Participants, Start_DateTime |
| `email-received` | Leads, Contacts | Incoming email (VERIFY the trigger is available on the edition) | id, module, message id, from |
| `record-updated` | Leads and Deals | Edit (any field) | id, module, Modified_Time |

- Use a different `ZOHO_WEBHOOK_TOKEN` in the sandbox and in production. The service treats each delivery as idempotent, so Zoho retries are safe.

## 8. "Open in Sales OS" custom button

- **Leads:** Setup → Modules → Leads → Links and Buttons → New. Placement: View page. Action: Open a URL: `${PUBLIC_BASE_URL}/records/lead/${Leads.Lead Id}`.
- **Deals:** do the same with `${PUBLIC_BASE_URL}/records/opportunity/${Deals.Deal Id}`.
- Make the buttons visible to the sales profiles only.

## 9. Audit the existing automation (Phase 0, D10)

Do this **before** routing is switched on, so that two routers never run at once.

1. **Rotation_Index round-robin.** Find what writes `Rotation_Index` on Leads. Check workflow rules, Deluge functions, assignment rules, and Schedules. Record the trigger, the user pool and the criteria.
2. **Decide (D10):**
   - **Retire it:** add `Sales_OS_Managed = false` (or is empty) to its criteria, so it keeps serving legacy and manual leads.
   - **Reuse it:** set `routing.yaml` accordingly, and have Sales OS skip routing.
   - The default is to exclude Sales OS leads from it.
3. **List every other active automation** on Leads and Deals: workflows, assignment rules, existing Blueprints, Deluge functions, approval processes and scoring rules. For each one, record whether it changes Owner, Lead_Status or Stage. Any rule that does must exclude `Sales_OS_Managed = true`, or be explicitly accepted.
4. Store the inventory in the Phase 0 exit notes.

## 10. Deploy the sandbox configuration to production

1. In the sandbox, run the full Phase 1 test: a test Lead converts to a Deal at Discovery under the Blueprint. Transitions are blocked without evidence, and Lost is blocked without a reason.
2. Setup → Sandbox → **Deploy** the changes: fields, layouts, Blueprint, validation rules, workflows, webhooks, button and conversion mapping. Check the deployment preview. Nothing may delete or rename an existing item.
3. Or apply the fields by script against production:
   `ZOHO_SETUP_ALLOW_PROD=yes npx tsx zoho-setup/apply.ts --apply --production-confirmed`
4. Rebuild the production webhooks with the production URL and token.
5. Record the production Blueprint transition ids in the production `zoho-mapping.yaml`.
6. Smoke test with **one** test Lead flagged `Sales_OS_Managed = true`, then delete that test Lead. Legacy records remain untouched until Phase 6.

# Problems and fixes

From the commit log. Newest first.

| Date | Commit | Problem | Fix |
|---|---|---|---|
| 2026-11-28 | c26d601 | Lead popup would not scroll once the top section grew past the screen | Whole popup scrolls as one; close button stays put |
| 2026-11-26 | 8818d58 | 'Not our service' tab showed even with 0 leads | Tab shows only when it has leads |
| 2026-11-26 | f7d35c0, 53b4847, 00c786f | 3,000+ leads 'Held'; ~2,200 were trademark/hiring campaign leads (a service we don't sell) | Own 'Not our service' tab; Held shows real holds only; on-demand research and passed leads not blocked; Source shows the campaign |
| 2026-11-26 | d5f9574 | No Zoho status (Untouched/CNR/Dead) or time the lead came in | Status badge and date + IST time on each lead |
| 2026-11-24 | 707097a | Sync note said every 5 min | Local copy actually syncs every 1 min (full check daily) |
| 2026-11-27 | c703f9c | Audit: no last-contact time, no list of leads needing action, call info hidden, manager numbers all 0, unverified roles gave Tier A, credit failures needed manual re-run, ~1% research cut off | Last contact time, Needs action tab, Before you call block, real manager numbers, unverified role capped, auto re-run, longer answers + retry |
| 2026-11-27 | 6750d42 | Audit: 0 converted leads mirrored (conversion 0%), no call button on lead card, Leads page never refreshed, 374 unknown-role leads auto-passed, empty manager view with allocation off, 1,586 junk unlinked-call reviews | Converted-lead sync, contact buttons, auto-refresh, unknown roles to review, owner workload table, unlinked-call cleanup |
| 2026-11-27 | e5e327e | 179 no-company leads showed 'Ready · Tier C' as if researched; 73 leads showed 'Enriched' with no phone/email found | 'Research skipped · not enough info' and 'Enriched · no contact found' labels; counts fixed |
| 2026-11-27 | 6d53c76 | Research failed for every new lead since midnight: Anthropic credit ran out | Automatic switch to a second Anthropic key when credit runs out (daily re-try, monthly reset, alert, Ops page shows active key) |
| 2026-11-27 | 2676958 | Some new leads still over 1 min: waited 51 s for a worker busy with backfill; Leads list refreshed only every 60 s | Own queue + 2 workers for new/on-demand work; Leads list sync every 20 s |
| 2026-11-26 | 2f035ae | New leads still ~1 min to research | New-lead check every 20 s (was 60 s) |
| 2026-11-26 | ff7691f | New leads took ~3 min typical, 13+ min worst before research finished (5-min check; queued behind backfill) | New-lead check every 1 min; new and on-demand research jump ahead of backfill in the queue |
| 2026-11-26 | ad4fcfb | Leftover UI flaws: phone table and decision makers cut off, tab outline after click, gaps on Research tab, pale loader, Leads error without Try again | Phone cards, keyboard-only focus ring, column layout, darker header skeleton, Try again |
| 2026-11-26 | 41aaf87 | Many small UI flaws (text cut off on phone, cramped bulk bar, empty tabs with no hint, browser confirm popups, errors shown over 'all clear' empty states, no checks on allocation rules) | Browser audit of every page; wrapped/stacked layouts, in-app dialogs, Try again on errors, field checks + unsaved state |
| 26 Nov | e61f639 | No report of deals by tier or how each rep performs | New Sales report page: deals by tier, rep ranking, skill matrix |
| 25 Nov | 803db17 | Lots of empty space on wide screens; "Ready · Tier B" split over two lines | Page uses full width (up to 1920px); short badges stay on one line |
| 25 Nov | 3995620 | Add lead by hand was too complicated | Removed; only existing Zoho leads |
| 25 Nov | a6e2355 | No way to research/enrich Zoho leads of our choosing | Tick leads, then Research or Enrich (managers/admins) |
| 25 Nov | a6e2355 | "Enrich anyway" was logged even when nothing was enriched | Logged only when enrichment really starts |
| 25 Nov | ad6dae3, 12ea6ca | Why card said "Role not confirmed" for a Founder & CEO (title known from Apollo) | Card uses the job title, checked with the same rules as the gate |
| 25 Nov | 6b83623, 12ea6ca | Restarts counted as failed research, so a lead hit its 3 tries a day (Monil) | Restart cut-offs don't count; 3 real failures a day still stop it |
| 25 Nov | 20bd47e | Owner filter listed everyone in Zoho, not the sales team; no way to remove a user | Owner list = app Users with salesperson/manager role; admins can remove a user |
| 25 Nov | 38679df | Searching a full name ("Monil Porwal") found nothing | Each word can match a different field (first name, last name, company, email) |
| 25 Nov | c4ca178 | 4 workers still not enough: 4 call-transcript retries filled all 4 workers, so research still waited | Retries are scheduled on the queue for later; no worker sits waiting |
| 25 Nov | e20ed12 | Research and enrichment waited behind other jobs: one worker, and a failed job waited 5 min before retrying | 4 queue workers instead of 1 |
| 25 Nov | d4d7132 | A deploy cut off running research and blocked the lead for an hour | Cut-off research is marked failed at startup, so it can run again |
| 25 Nov | 2f1141b | Leads with a skipped status (e.g. Semi-Qualified) could not be researched; stray "—" and empty "Research details" in the lead panel | Managers get "Research anyway"; empty bits hidden |
| 25 Nov | 582ffd2 | "Why" for a lead was vague and the panel was cluttered | "Why this lead" card (Helps / Hurts / Not sure yet); details folded away |
| 25 Nov | efa571b | Salespeople could use Enrich | Enrich for managers and admins only (buttons hidden, server refuses) |
| 24 Nov | d027c61 | Long names spilled out of their badges (registry name cut off) | Badges wrap |
| 24 Nov | 496f112 | "No leads here" flashed while a tab loaded; phone table too wide | Spinner while loading; phone table fits |
| 24 Nov | aede6dc | Leads page slow: tab counts refetched too often | Counts cached 60 s, fewer refetches |
| 24 Nov | 707097a | Leads list slow (read live from Zoho) | Local copy of Zoho leads, synced every 5 min |

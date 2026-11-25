# Problems and fixes

From the commit log. Newest first.

| Date | Commit | Problem | Fix |
|---|---|---|---|
| 25 Nov | 20bd47e | Owner filter listed everyone in Zoho, not the sales team; no way to remove a user | Owner list = app Users with salesperson/manager role; admins can remove a user |
| 25 Nov | 38679df | Searching a full name ("Monil Porwal") found nothing | Each word can match a different field (first name, last name, company, email) |
| 25 Nov | not fixed yet | Restarts count as failed research, so a lead hits its 3 tries a day (Monil today) | Open: don't count restart cut-offs |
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

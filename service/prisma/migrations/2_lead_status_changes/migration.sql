-- Lead status changes seen in Zoho (read-only): one row each time the lead mirror finds a lead's Zoho Lead_Status changed.
-- changed_at = the lead's Zoho Modified_Time on the read that showed the new status; detected_at = when Sales OS saw it.
CREATE TABLE public.lead_status_changes (
    id bigserial PRIMARY KEY,
    lead_id text NOT NULL,
    from_status text,
    to_status text,
    changed_at timestamp with time zone NOT NULL,
    detected_at timestamp with time zone NOT NULL,
    owner_id text,
    lead_name text
);

CREATE INDEX lead_status_changes_lead_idx ON public.lead_status_changes USING btree (lead_id, changed_at DESC);

CREATE INDEX lead_status_changes_at_idx ON public.lead_status_changes USING btree (changed_at DESC);

-- One row per (lead, change): the daily full pass and two instances may see the same change twice.
CREATE UNIQUE INDEX lead_status_changes_uniq ON public.lead_status_changes USING btree (lead_id, changed_at, (COALESCE(from_status, '')), (COALESCE(to_status, '')));

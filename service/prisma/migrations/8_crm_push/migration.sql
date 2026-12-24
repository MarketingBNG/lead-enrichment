-- Lead data Sales OS sends to the CRM (its own fields there): one row per lead. dirty_at = waiting to be sent.
CREATE TABLE public.crm_push (
    lead_id text PRIMARY KEY,
    dirty_at timestamp with time zone,
    next_try_at timestamp with time zone,
    fails integer NOT NULL DEFAULT 0,
    error text,
    hash text,
    pushed_at timestamp with time zone,
    started_at timestamp with time zone,
    crm_modified_at timestamp with time zone,
    saved_activity_at timestamp with time zone,
    saved_modified_at timestamp with time zone,
    ready_at timestamp with time zone,
    filled jsonb NOT NULL DEFAULT '{}'::jsonb,
    filling jsonb
);

CREATE INDEX crm_push_dirty_idx ON public.crm_push USING btree (dirty_at) WHERE (dirty_at IS NOT NULL);

-- Local copy of the Zoho leads (read-only mirror, refreshed by the leadMirrorSync job). Zoho is never written.
-- data = the listed lead exactly as the Zoho adapter returned it; the other columns are indexed copies for filtering and ordering.
CREATE TABLE public.zoho_leads (
    id text NOT NULL,
    data jsonb NOT NULL,
    created_at timestamp with time zone,
    modified_at timestamp with time zone,
    status text,
    owner_id text,
    search text DEFAULT ''::text NOT NULL,
    converted boolean DEFAULT false NOT NULL,
    synced_at timestamp with time zone NOT NULL
);

ALTER TABLE ONLY public.zoho_leads
    ADD CONSTRAINT zoho_leads_pkey PRIMARY KEY (id);

CREATE INDEX zoho_leads_created_idx ON public.zoho_leads USING btree (created_at DESC, id DESC);

CREATE INDEX zoho_leads_modified_idx ON public.zoho_leads USING btree (modified_at);

CREATE INDEX zoho_leads_owner_idx ON public.zoho_leads USING btree (owner_id);

CREATE INDEX zoho_leads_status_idx ON public.zoho_leads USING btree (status);

CREATE INDEX zoho_leads_synced_idx ON public.zoho_leads USING btree (synced_at);


CREATE FUNCTION public.audit_log_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only (% rejected)', TG_OP;
END;
$$;

CREATE TABLE public.audit_log (
    seq bigint NOT NULL,
    id text NOT NULL,
    at timestamp with time zone NOT NULL,
    record_type text NOT NULL,
    record_id text NOT NULL,
    action text NOT NULL,
    fields jsonb NOT NULL,
    source text NOT NULL,
    workflow_version text NOT NULL,
    actor_type text NOT NULL,
    actor_id text NOT NULL,
    reason text NOT NULL,
    CONSTRAINT audit_log_actor_type_check CHECK ((actor_type = ANY (ARRAY['human'::text, 'system'::text])))
);

CREATE SEQUENCE public.audit_log_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.audit_log_seq_seq OWNED BY public.audit_log.seq;

CREATE TABLE public.conversations (
    id text NOT NULL,
    provider_ref text NOT NULL,
    meeting_time timestamp with time zone NOT NULL,
    linked_type text,
    linked_id text,
    transcript_url text,
    summary text NOT NULL,
    extraction jsonb,
    created_at timestamp with time zone NOT NULL
);

CREATE TABLE public.dead_letters (
    seq bigint NOT NULL,
    id text NOT NULL,
    event_id text NOT NULL,
    event jsonb NOT NULL,
    reason text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    replayed_at timestamp with time zone
);

CREATE SEQUENCE public.dead_letters_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.dead_letters_seq_seq OWNED BY public.dead_letters.seq;

CREATE TABLE public.enrichment_credits (
    provider text NOT NULL,
    day text NOT NULL,
    bucket text NOT NULL,
    used integer DEFAULT 0 NOT NULL,
    CONSTRAINT enrichment_credits_used_check CHECK ((used >= 0))
);

CREATE TABLE public.enrichments (
    id text NOT NULL,
    zoho_lead_id text NOT NULL,
    provider text NOT NULL,
    status text NOT NULL,
    request_key text NOT NULL,
    reason text NOT NULL,
    day text NOT NULL,
    requested_by text,
    data jsonb,
    requested_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone,
    error text,
    dispatched_at timestamp with time zone,
    CONSTRAINT enrichments_provider_check CHECK ((provider = ANY (ARRAY['apollo'::text, 'clay'::text]))),
    CONSTRAINT enrichments_reason_check CHECK ((reason = ANY (ARRAY['new'::text, 'backfill'::text, 'on_demand'::text]))),
    CONSTRAINT enrichments_status_check CHECK ((status = ANY (ARRAY['requested'::text, 'done'::text, 'not_found'::text, 'failed'::text])))
);

CREATE TABLE public.events (
    seq bigint NOT NULL,
    event_id text NOT NULL,
    event_type text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    source text NOT NULL,
    object_type text NOT NULL,
    object_id text NOT NULL,
    idempotency_key text NOT NULL,
    payload_version text NOT NULL,
    data jsonb NOT NULL,
    status text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_error text,
    updated_at timestamp with time zone NOT NULL
);

CREATE SEQUENCE public.events_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.events_seq_seq OWNED BY public.events.seq;

CREATE TABLE public.idempotency_keys (
    key text NOT NULL,
    event_id text NOT NULL,
    claimed_at timestamp with time zone NOT NULL
);

CREATE TABLE public.kv (
    key text NOT NULL,
    value text NOT NULL,
    updated_at timestamp with time zone NOT NULL
);

CREATE TABLE public.lead_research (
    id text NOT NULL,
    zoho_lead_id text NOT NULL,
    status text NOT NULL,
    request_key text NOT NULL,
    reason text NOT NULL,
    day text NOT NULL,
    requested_by text,
    model text,
    prompt_version text,
    data jsonb,
    gate jsonb,
    usage jsonb,
    error text,
    requested_at timestamp with time zone NOT NULL,
    dispatched_at timestamp with time zone,
    completed_at timestamp with time zone,
    feedback jsonb,
    CONSTRAINT lead_research_reason_check CHECK ((reason = ANY (ARRAY['new'::text, 'backfill'::text, 'on_demand'::text]))),
    CONSTRAINT lead_research_status_check CHECK ((status = ANY (ARRAY['requested'::text, 'done'::text, 'failed'::text, 'skipped'::text])))
);

CREATE TABLE public.overlay_activities (
    seq bigint NOT NULL,
    id text NOT NULL,
    linked_type text NOT NULL,
    linked_id text NOT NULL,
    at timestamp with time zone NOT NULL,
    data jsonb NOT NULL
);

CREATE SEQUENCE public.overlay_activities_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.overlay_activities_seq_seq OWNED BY public.overlay_activities.seq;

CREATE TABLE public.overlay_conversations (
    id text NOT NULL,
    provider_ref text NOT NULL,
    data jsonb NOT NULL,
    updated_at timestamp with time zone NOT NULL
);

CREATE TABLE public.overlay_notes (
    seq bigint NOT NULL,
    id text NOT NULL,
    linked_type text NOT NULL,
    linked_id text NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    created_at timestamp with time zone NOT NULL
);

CREATE SEQUENCE public.overlay_notes_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.overlay_notes_seq_seq OWNED BY public.overlay_notes.seq;

CREATE TABLE public.overlay_records (
    seq bigint NOT NULL,
    record_type text NOT NULL,
    record_id text NOT NULL,
    local boolean DEFAULT false NOT NULL,
    data jsonb DEFAULT '{}'::jsonb NOT NULL,
    patch jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone NOT NULL
);

CREATE SEQUENCE public.overlay_records_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.overlay_records_seq_seq OWNED BY public.overlay_records.seq;

CREATE TABLE public.overlay_tasks (
    seq bigint NOT NULL,
    id text NOT NULL,
    linked_type text NOT NULL,
    linked_id text NOT NULL,
    local boolean NOT NULL,
    data jsonb NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone
);

CREATE SEQUENCE public.overlay_tasks_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.overlay_tasks_seq_seq OWNED BY public.overlay_tasks.seq;

CREATE TABLE public.review_items (
    seq bigint NOT NULL,
    id text NOT NULL,
    kind text NOT NULL,
    status text NOT NULL,
    record_type text NOT NULL,
    record_id text NOT NULL,
    assignee_id text,
    title text NOT NULL,
    payload jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    decided_at timestamp with time zone,
    decided_by text,
    decision_note text,
    edits jsonb,
    idempotency_key text NOT NULL
);

CREATE SEQUENCE public.review_items_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.review_items_seq_seq OWNED BY public.review_items.seq;

CREATE TABLE public.schema_migrations (
    name text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.send_attempts (
    id text NOT NULL,
    approval_id text NOT NULL,
    state text NOT NULL,
    message_id text,
    error text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT send_attempts_state_check CHECK ((state = ANY (ARRAY['attempting'::text, 'sent'::text, 'unknown'::text, 'failed_before_send'::text])))
);

CREATE TABLE public.user_roles (
    email text NOT NULL,
    role text NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT user_roles_email_check CHECK ((email = lower(email))),
    CONSTRAINT user_roles_role_check CHECK ((role = ANY (ARRAY['salesperson'::text, 'manager'::text, 'ops_admin'::text])))
);

CREATE TABLE public.users_seen (
    email text NOT NULL,
    name text NOT NULL,
    last_seen_at timestamp with time zone NOT NULL,
    CONSTRAINT users_seen_email_check CHECK ((email = lower(email)))
);

ALTER TABLE ONLY public.audit_log ALTER COLUMN seq SET DEFAULT nextval('public.audit_log_seq_seq'::regclass);

ALTER TABLE ONLY public.dead_letters ALTER COLUMN seq SET DEFAULT nextval('public.dead_letters_seq_seq'::regclass);

ALTER TABLE ONLY public.events ALTER COLUMN seq SET DEFAULT nextval('public.events_seq_seq'::regclass);

ALTER TABLE ONLY public.overlay_activities ALTER COLUMN seq SET DEFAULT nextval('public.overlay_activities_seq_seq'::regclass);

ALTER TABLE ONLY public.overlay_notes ALTER COLUMN seq SET DEFAULT nextval('public.overlay_notes_seq_seq'::regclass);

ALTER TABLE ONLY public.overlay_records ALTER COLUMN seq SET DEFAULT nextval('public.overlay_records_seq_seq'::regclass);

ALTER TABLE ONLY public.overlay_tasks ALTER COLUMN seq SET DEFAULT nextval('public.overlay_tasks_seq_seq'::regclass);

ALTER TABLE ONLY public.review_items ALTER COLUMN seq SET DEFAULT nextval('public.review_items_seq_seq'::regclass);

ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_seq_key UNIQUE (seq);

ALTER TABLE ONLY public.conversations
    ADD CONSTRAINT conversations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.conversations
    ADD CONSTRAINT conversations_provider_ref_key UNIQUE (provider_ref);

ALTER TABLE ONLY public.dead_letters
    ADD CONSTRAINT dead_letters_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.dead_letters
    ADD CONSTRAINT dead_letters_seq_key UNIQUE (seq);

ALTER TABLE ONLY public.enrichment_credits
    ADD CONSTRAINT enrichment_credits_pkey PRIMARY KEY (provider, day, bucket);

ALTER TABLE ONLY public.enrichments
    ADD CONSTRAINT enrichments_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.enrichments
    ADD CONSTRAINT enrichments_request_key_key UNIQUE (request_key);

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_pkey PRIMARY KEY (event_id);

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_seq_key UNIQUE (seq);

ALTER TABLE ONLY public.idempotency_keys
    ADD CONSTRAINT idempotency_keys_pkey PRIMARY KEY (key);

ALTER TABLE ONLY public.kv
    ADD CONSTRAINT kv_pkey PRIMARY KEY (key);

ALTER TABLE ONLY public.lead_research
    ADD CONSTRAINT lead_research_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.lead_research
    ADD CONSTRAINT lead_research_request_key_key UNIQUE (request_key);

ALTER TABLE ONLY public.overlay_activities
    ADD CONSTRAINT overlay_activities_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.overlay_activities
    ADD CONSTRAINT overlay_activities_seq_key UNIQUE (seq);

ALTER TABLE ONLY public.overlay_conversations
    ADD CONSTRAINT overlay_conversations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.overlay_conversations
    ADD CONSTRAINT overlay_conversations_provider_ref_key UNIQUE (provider_ref);

ALTER TABLE ONLY public.overlay_notes
    ADD CONSTRAINT overlay_notes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.overlay_notes
    ADD CONSTRAINT overlay_notes_seq_key UNIQUE (seq);

ALTER TABLE ONLY public.overlay_records
    ADD CONSTRAINT overlay_records_pkey PRIMARY KEY (record_type, record_id);

ALTER TABLE ONLY public.overlay_records
    ADD CONSTRAINT overlay_records_seq_key UNIQUE (seq);

ALTER TABLE ONLY public.overlay_tasks
    ADD CONSTRAINT overlay_tasks_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.overlay_tasks
    ADD CONSTRAINT overlay_tasks_seq_key UNIQUE (seq);

ALTER TABLE ONLY public.review_items
    ADD CONSTRAINT review_items_idempotency_key_key UNIQUE (idempotency_key);

ALTER TABLE ONLY public.review_items
    ADD CONSTRAINT review_items_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.review_items
    ADD CONSTRAINT review_items_seq_key UNIQUE (seq);

ALTER TABLE ONLY public.schema_migrations
    ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (name);

ALTER TABLE ONLY public.send_attempts
    ADD CONSTRAINT send_attempts_approval_id_key UNIQUE (approval_id);

ALTER TABLE ONLY public.send_attempts
    ADD CONSTRAINT send_attempts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.user_roles
    ADD CONSTRAINT user_roles_pkey PRIMARY KEY (email);

ALTER TABLE ONLY public.users_seen
    ADD CONSTRAINT users_seen_pkey PRIMARY KEY (email);

CREATE INDEX audit_log_record_idx ON public.audit_log USING btree (record_type, record_id, seq);

CREATE INDEX enrichments_lead_idx ON public.enrichments USING btree (zoho_lead_id, requested_at DESC);

CREATE INDEX enrichments_requested_by_idx ON public.enrichments USING btree (requested_by, day, reason);

CREATE INDEX enrichments_status_idx ON public.enrichments USING btree (status);

CREATE INDEX events_status_type_idx ON public.events USING btree (status, event_type);

CREATE INDEX lead_research_lead_idx ON public.lead_research USING btree (zoho_lead_id, requested_at DESC);

CREATE INDEX lead_research_status_idx ON public.lead_research USING btree (status);

CREATE INDEX overlay_activities_linked_idx ON public.overlay_activities USING btree (linked_type, linked_id, at DESC);

CREATE INDEX overlay_notes_linked_idx ON public.overlay_notes USING btree (linked_type, linked_id);

CREATE INDEX overlay_tasks_linked_idx ON public.overlay_tasks USING btree (linked_type, linked_id);

CREATE INDEX review_items_queue_idx ON public.review_items USING btree (status, kind, assignee_id);

CREATE TRIGGER audit_log_no_mutation BEFORE DELETE OR UPDATE ON public.audit_log FOR EACH ROW EXECUTE FUNCTION public.audit_log_append_only();


-- Activity log: one row for every change a person or API key makes, every automatic action Sales OS takes, every webhook call,
-- and when people open Sales OS or sign out. No page views or other reads. No response bodies, no query strings. Kept 400 days.
CREATE TABLE public.activity_log (
    seq bigserial PRIMARY KEY,
    id text NOT NULL,
    at timestamp with time zone NOT NULL,
    actor_type text NOT NULL,
    actor_id text NOT NULL,
    actor_name text,
    role text,
    action text NOT NULL,
    label text NOT NULL,
    record_type text,
    record_id text,
    record_name text,
    method text,
    route text,
    status integer,
    ok boolean NOT NULL DEFAULT true,
    ms integer,
    details jsonb
);

CREATE UNIQUE INDEX activity_log_id_key ON public.activity_log USING btree (id);

CREATE INDEX activity_log_at_idx ON public.activity_log USING btree (at DESC);

CREATE INDEX activity_log_actor_idx ON public.activity_log USING btree (actor_id, seq DESC);

CREATE INDEX activity_log_record_idx ON public.activity_log USING btree (record_id, seq DESC) WHERE record_id IS NOT NULL;

CREATE INDEX activity_log_action_idx ON public.activity_log USING btree (action, seq DESC);

-- In-app notifications (the bell in Sales OS). One row per recipient and message per day (id = hash of both and the day).
-- The recipient is an email (lower case), a Zoho user id or a group ("managers", "ops"). Kept 90 days.
CREATE TABLE public.notifications (
    seq bigserial PRIMARY KEY,
    id text NOT NULL,
    recipient text NOT NULL,
    message text NOT NULL,
    link text,
    at timestamp with time zone NOT NULL
);

CREATE UNIQUE INDEX notifications_id_key ON public.notifications USING btree (id);

CREATE INDEX notifications_recipient_idx ON public.notifications USING btree (recipient, at DESC);

CREATE INDEX notifications_at_idx ON public.notifications USING btree (at);

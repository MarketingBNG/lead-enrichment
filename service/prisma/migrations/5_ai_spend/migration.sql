-- AI spend log: one row per AI call (and per batch answer) with the tokens and web searches it used. Dollars are worked out when
-- read, from list prices. Feeds the monthly spend figure and the 70% / 90% warnings. Kept 400 days.
CREATE TABLE public.ai_spend (
    seq bigserial PRIMARY KEY,
    at timestamp with time zone NOT NULL,
    task text NOT NULL,
    model_id text NOT NULL,
    batch boolean NOT NULL DEFAULT false,
    api_key text,
    ref text,
    input_tokens bigint NOT NULL DEFAULT 0,
    cache_read_tokens bigint NOT NULL DEFAULT 0,
    cache_write_tokens bigint NOT NULL DEFAULT 0,
    output_tokens bigint NOT NULL DEFAULT 0,
    web_searches integer NOT NULL DEFAULT 0,
    requests integer NOT NULL DEFAULT 0
);

CREATE INDEX ai_spend_at_idx ON public.ai_spend USING btree (at);

-- A batch answer is logged once even if its batch is read twice.
CREATE UNIQUE INDEX ai_spend_ref_key ON public.ai_spend USING btree (ref) WHERE ref IS NOT NULL;

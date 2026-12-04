-- API keys for other apps (Apollo/Clay style): only the sha256 of a key is stored; the key is shown once when created.
-- api_request_log: every call made with an API key (and with a wrong one). No bodies, no query strings. Kept 90 days.

-- CreateTable
CREATE TABLE "api_keys" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "acts_as_email" TEXT,
    "can_spend" BOOLEAN NOT NULL DEFAULT false,
    "rate_per_min" INTEGER NOT NULL DEFAULT 60,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "last_used_at" TIMESTAMPTZ(6),
    "expires_at" TIMESTAMPTZ(6),
    "revoked_at" TIMESTAMPTZ(6),

    CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_request_log" (
    "seq" BIGSERIAL NOT NULL,
    "key_id" TEXT,
    "key_prefix" TEXT,
    "method" TEXT NOT NULL,
    "route" TEXT,
    "path" TEXT NOT NULL,
    "status" INTEGER NOT NULL,
    "ms" INTEGER NOT NULL,
    "ip" TEXT,
    "error_code" TEXT,
    "at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "api_request_log_pkey" PRIMARY KEY ("seq")
);

-- CreateIndex
CREATE UNIQUE INDEX "api_keys_hash_key" ON "api_keys"("hash");

-- CreateIndex
CREATE INDEX "api_request_log_key_idx" ON "api_request_log"("key_id", "seq" DESC);

-- CreateIndex
CREATE INDEX "api_request_log_at_idx" ON "api_request_log"("at");

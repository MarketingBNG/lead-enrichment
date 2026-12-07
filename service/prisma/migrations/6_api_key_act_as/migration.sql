-- API keys that act for any person: a key with acts_for_any names the person per call in the x-act-as header
-- (e.g. a dialer serving every rep). api_request_log.acted_as keeps who each call was made for.

-- AlterTable
ALTER TABLE "api_keys" ADD COLUMN     "acts_for_any" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "api_request_log" ADD COLUMN     "acted_as" TEXT;

-- CreateIndex
CREATE INDEX "api_request_log_acted_as_idx" ON "api_request_log"("acted_as", "seq" DESC);

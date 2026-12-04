-- Standard index creation blocks writes while building; run in the pre-deploy migration job.
CREATE INDEX "events_payload_search_gin_idx" ON "events" USING GIN ("payload" jsonb_ops);

ALTER TABLE "workspaces"
  ADD COLUMN "alert_webhook_url" TEXT,
  ADD COLUMN "dlq_alerts_enabled" BOOLEAN NOT NULL DEFAULT true;

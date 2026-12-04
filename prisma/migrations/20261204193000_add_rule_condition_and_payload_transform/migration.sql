-- AlterTable
ALTER TABLE "routing_rules"
  ADD COLUMN "condition" JSONB,
  ADD COLUMN "payload_transform" TEXT;

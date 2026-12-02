ALTER TYPE "delivery_status" ADD VALUE 'PROCESSING' AFTER 'RETRYING';

ALTER TABLE "workspaces" ADD COLUMN "retention_days" INTEGER;

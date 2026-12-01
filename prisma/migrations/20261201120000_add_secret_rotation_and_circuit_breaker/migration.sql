-- AlterTable
ALTER TABLE "workspaces" ADD COLUMN "previous_signing_secret_encrypted" TEXT,
ADD COLUMN "previous_signing_secret_expires_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "integrations" ADD COLUMN "paused_at" TIMESTAMP(3),
ADD COLUMN "paused_reason" TEXT;

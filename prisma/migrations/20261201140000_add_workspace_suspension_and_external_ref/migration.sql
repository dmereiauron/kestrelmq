-- DropIndex
DROP INDEX "users_normalized_email_key";

-- AlterTable
ALTER TABLE "users" DROP COLUMN "normalized_email";

-- AlterTable
ALTER TABLE "workspaces" DROP COLUMN "plan",
ADD COLUMN     "external_ref" TEXT,
ADD COLUMN     "is_suspended" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "suspended_reason" TEXT;

-- DropEnum
DROP TYPE "workspace_plan";

-- CreateIndex
CREATE UNIQUE INDEX "workspaces_external_ref_key" ON "workspaces"("external_ref");


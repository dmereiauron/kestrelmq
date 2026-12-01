-- Retire the ENTERPRISE plan tier (2-tier pricing: FREE, PRO).
-- Data-preserving: legacy ENTERPRISE workspaces are mapped to PRO before the
-- enum value is dropped, so no workspace row is deleted or left invalid.

-- 1. Map legacy rows.
UPDATE "workspaces" SET "plan" = 'PRO' WHERE "plan" = 'ENTERPRISE';

-- 2. Recreate the enum without ENTERPRISE (Postgres cannot drop an enum value in place).
ALTER TYPE "workspace_plan" RENAME TO "workspace_plan_old";
CREATE TYPE "workspace_plan" AS ENUM ('FREE', 'PRO');
ALTER TABLE "workspaces" ALTER COLUMN "plan" DROP DEFAULT;
ALTER TABLE "workspaces"
  ALTER COLUMN "plan" TYPE "workspace_plan" USING ("plan"::text::"workspace_plan");
ALTER TABLE "workspaces" ALTER COLUMN "plan" SET DEFAULT 'FREE';
DROP TYPE "workspace_plan_old";

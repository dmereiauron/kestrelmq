CREATE TYPE "trigger_source" AS ENUM ('api', 'dashboard', 'mcp');

ALTER TABLE "events" ADD COLUMN "triggered_by" "trigger_source" NOT NULL DEFAULT 'api';

ALTER TABLE "deliveries" ADD COLUMN "triggered_by" "trigger_source" NOT NULL DEFAULT 'api';

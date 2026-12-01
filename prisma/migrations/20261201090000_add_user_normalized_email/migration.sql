-- Anti-abuse: canonical email (gmail dot/+tag collapsing) with a unique index.
-- Nullable so multiple legacy/self-hosted rows without a value never collide.
ALTER TABLE "users" ADD COLUMN "normalized_email" TEXT;

-- Backfill; when several existing users normalise to the same address the oldest keeps it
-- and the others stay NULL, so the unique index below can always be created.
WITH computed AS (
  SELECT
    "id",
    "created_at",
    CASE
      WHEN split_part(lower("email"), '@', 2) IN ('gmail.com', 'googlemail.com')
        THEN replace(split_part(split_part(lower("email"), '@', 1), '+', 1), '.', '') || '@gmail.com'
      ELSE lower("email")
    END AS "normalized"
  FROM "users"
),
ranked AS (
  SELECT "id", "normalized",
         row_number() OVER (PARTITION BY "normalized" ORDER BY "created_at", "id") AS "rn"
  FROM computed
)
UPDATE "users" u
SET "normalized_email" = r."normalized"
FROM ranked r
WHERE u."id" = r."id" AND r."rn" = 1;

CREATE UNIQUE INDEX "users_normalized_email_key" ON "users"("normalized_email");

-- Defense in depth: a workspace must always keep at least one OWNER, even for writes that bypass
-- the API (e.g. direct Supabase PostgREST calls). Mirrors WorkspacesService #assertNotSoleOwner.
CREATE OR REPLACE FUNCTION "enforce_sole_owner"() RETURNS trigger AS $$
DECLARE
  other_owners integer;
BEGIN
  IF OLD."role"::text <> 'OWNER' THEN
    RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW."role"::text = 'OWNER' AND NEW."workspace_id" = OLD."workspace_id" THEN
    RETURN NEW;
  END IF;

  -- Serialize concurrent demotions/removals per workspace. NO KEY UPDATE does not block member
  -- inserts (FK KEY SHARE). No row means the workspace itself is being deleted (cascade): allow.
  PERFORM 1 FROM "workspaces" WHERE "id" = OLD."workspace_id" FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  SELECT count(*) INTO other_owners FROM (
    SELECT 1 FROM "workspace_members"
    WHERE "workspace_id" = OLD."workspace_id" AND "role"::text = 'OWNER' AND "id" <> OLD."id"
    FOR UPDATE
  ) AS owners;

  IF other_owners = 0 THEN
    RAISE EXCEPTION 'SOLE_OWNER_DEMOTION_FORBIDDEN'
      USING ERRCODE = 'P0001', HINT = 'Workspace must keep at least one OWNER';
  END IF;

  RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "workspace_members_sole_owner_guard"
BEFORE UPDATE OR DELETE ON "workspace_members"
FOR EACH ROW EXECUTE FUNCTION "enforce_sole_owner"();

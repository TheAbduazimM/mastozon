-- =============================================================================
-- 004_team_roles_array.sql — Support multiple roles per team member
-- =============================================================================

BEGIN;

ALTER TABLE team_members
  ADD COLUMN IF NOT EXISTS roles text[] NOT NULL DEFAULT ARRAY['Актёр озвучки']::text[];

UPDATE team_members
SET roles = CASE
  WHEN trim(coalesce(role, '')) = '' THEN ARRAY['Актёр озвучки']::text[]
  ELSE regexp_split_to_array(trim(role), '\s*,\s*')
END
WHERE cardinality(roles) = 0
   OR (roles = ARRAY['Актёр озвучки']::text[] AND trim(coalesce(role, '')) <> '' AND role <> 'Актёр озвучки');

COMMIT;

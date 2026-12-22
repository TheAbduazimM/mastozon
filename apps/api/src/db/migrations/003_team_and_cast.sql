-- =============================================================================
-- 003_team_and_cast.sql — Voice acting team profiles & episode character cast
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS team_members (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  username text NOT NULL CHECK (username ~ '^[A-Za-z0-9_.-]{2,40}$'),
  display_name text NOT NULL CHECK (length(trim(display_name)) > 0),
  avatar_url text,
  bio text NOT NULL DEFAULT '',
  role text NOT NULL DEFAULT 'Актёр озвучки',
  socials jsonb NOT NULL DEFAULT '{}'::jsonb,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS team_members_username_lower_uidx
  ON team_members (lower(username));
CREATE UNIQUE INDEX IF NOT EXISTS team_members_user_id_uidx
  ON team_members (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_members_sort_idx
  ON team_members (sort_order ASC, lower(display_name) ASC);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'team_members_set_updated_at') THEN
    CREATE TRIGGER team_members_set_updated_at
      BEFORE UPDATE ON team_members
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS episode_cast (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  episode_id uuid NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  character_name text NOT NULL CHECK (length(trim(character_name)) > 0),
  member_id uuid NOT NULL REFERENCES team_members(id) ON DELETE CASCADE,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS episode_cast_episode_sort_idx
  ON episode_cast (episode_id, sort_order ASC, created_at ASC);
CREATE INDEX IF NOT EXISTS episode_cast_member_idx
  ON episode_cast (member_id, created_at DESC);

COMMIT;

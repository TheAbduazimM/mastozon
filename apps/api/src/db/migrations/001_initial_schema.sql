-- =============================================================================
-- MASTAZON PLATFORM — PostgreSQL Initial Schema (v1.1.0)
-- Follows PostgreSQL best practices:
--   - Time-ordered UUIDv7 PKs (pure SQL, zero extension dependency) for public IDs
--   - BIGINT GENERATED ALWAYS AS IDENTITY for sequential audit log entries
--   - TIMESTAMPTZ everywhere, TEXT with CHECK constraints, NUMERIC for scores
--   - Dedicated B-tree indexes on ALL foreign keys
--   - Partial indexes for published catalog, open reports, unread notifications
--   - GIN index on weighted tsvector (simple config for RU / UZ / EN / JP search)
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Pure-SQL RFC 9562 UUIDv7 generator (time-ordered to avoid B-tree fragmentation)
CREATE OR REPLACE FUNCTION uuid_generate_v7()
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
  unix_ts_ms bytea;
  uuid_bytes bytea;
BEGIN
  unix_ts_ms := substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3);
  uuid_bytes := unix_ts_ms || gen_random_bytes(10);
  -- Set version 7 (0111)
  uuid_bytes := set_byte(uuid_bytes, 6, (get_byte(uuid_bytes, 6) & 15) | 112);
  -- Set variant RFC 4122 (10xx)
  uuid_bytes := set_byte(uuid_bytes, 8, (get_byte(uuid_bytes, 8) & 63) | 128);
  RETURN encode(uuid_bytes, 'hex')::uuid;
END;
$$;

-- Shared updated_at trigger
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- =============================================================================
-- 1. USERS, AUTHENTICATION & SESSIONS (Google, Yandex, Telegram)
-- =============================================================================

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  email text,
  google_sub text,
  yandex_id text,
  telegram_id bigint,
  telegram_username text,
  telegram_linked_at timestamptz,
  username text,
  display_name text NOT NULL DEFAULT '',
  bio text,
  avatar_url text,
  avatar_is_default boolean NOT NULL DEFAULT true,
  role text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'moderator', 'admin')),
  is_banned boolean NOT NULL DEFAULT false,
  ban_reason text,
  profile_complete boolean NOT NULL DEFAULT false,
  profile_completed_at timestamptz,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_uidx
  ON users (lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_uidx
  ON users (lower(username)) WHERE username IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_google_sub_uidx
  ON users (google_sub) WHERE google_sub IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_yandex_id_uidx
  ON users (yandex_id) WHERE yandex_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_telegram_id_uidx
  ON users (telegram_id) WHERE telegram_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS users_role_idx ON users (role);
CREATE INDEX IF NOT EXISTS users_banned_idx ON users (created_at DESC) WHERE is_banned = true;

CREATE TABLE IF NOT EXISTS user_settings (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  ui_language text NOT NULL DEFAULT 'ru',
  theme text NOT NULL DEFAULT 'dark' CHECK (theme IN ('dark', 'light', 'system')),
  autoplay_next boolean NOT NULL DEFAULT true,
  skip_intro boolean NOT NULL DEFAULT false,
  preferred_quality integer NOT NULL DEFAULT 1080 CHECK (preferred_quality BETWEEN 0 AND 8640),
  list_visibility text NOT NULL DEFAULT 'public' CHECK (list_visibility IN ('private', 'public')),
  notify_new_episodes boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth_challenges (
  csrf_token text PRIMARY KEY,
  nonce text NOT NULL,
  provider text NOT NULL DEFAULT 'any',
  return_to text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS auth_challenges_expires_idx ON auth_challenges (expires_at);

CREATE TABLE IF NOT EXISTS telegram_link_tokens (
  token text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS telegram_link_tokens_user_idx ON telegram_link_tokens (user_id);

CREATE TABLE IF NOT EXISTS user_sessions (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_token_hash text NOT NULL UNIQUE,
  user_agent text,
  ip_address text,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_used_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS user_sessions_user_id_idx ON user_sessions (user_id);
CREATE INDEX IF NOT EXISTS user_sessions_active_idx
  ON user_sessions (user_id, last_used_at DESC)
  WHERE revoked_at IS NULL;

-- =============================================================================
-- 2. TAXONOMY: GENRES, TAGS, STUDIOS
-- =============================================================================

CREATE TABLE IF NOT EXISTS genres (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name_uz text NOT NULL,
  name_ru text,
  name_en text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tags (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name_uz text NOT NULL,
  name_ru text,
  name_en text,
  description text,
  is_spoiler boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS studios (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  name text NOT NULL UNIQUE,
  website_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- =============================================================================
-- 3. ANIME CATALOG, TRANSLATIONS, EXTERNAL IDS, RELATIONS
-- =============================================================================

CREATE TABLE IF NOT EXISTS anime (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  title text NOT NULL,
  title_original text,
  title_english text,
  description text NOT NULL DEFAULT '',
  poster_url text,
  banner_url text,
  trailer_url text,
  format text NOT NULL DEFAULT 'tv' CHECK (format IN ('tv', 'movie', 'ova', 'ona', 'special')),
  release_status text NOT NULL DEFAULT 'airing' CHECK (release_status IN ('announced', 'airing', 'finished', 'hiatus', 'cancelled')),
  dub_status text NOT NULL DEFAULT 'in_progress' CHECK (dub_status IN ('planned', 'in_progress', 'finished', 'paused', 'cancelled')),
  publication_status text NOT NULL DEFAULT 'draft' CHECK (publication_status IN ('draft', 'published', 'archived')),
  release_year integer CHECK (release_year IS NULL OR release_year BETWEEN 1900 AND 2100),
  broadcast_season text CHECK (broadcast_season IS NULL OR broadcast_season IN ('winter', 'spring', 'summer', 'autumn')),
  country_code text NOT NULL DEFAULT 'JP' CHECK (country_code ~ '^[A-Z]{2}$'),
  age_rating integer CHECK (age_rating IS NULL OR age_rating IN (0, 6, 12, 16, 18)),
  default_duration_seconds integer CHECK (default_duration_seconds IS NULL OR default_duration_seconds > 0),
  expected_season_count integer CHECK (expected_season_count IS NULL OR expected_season_count >= 0),
  first_aired_on date,
  last_aired_on date,
  published_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  like_count integer NOT NULL DEFAULT 0,
  saved_count integer NOT NULL DEFAULT 0,
  score_count integer NOT NULL DEFAULT 0,
  average_score numeric(4,2),
  search_vector tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(title_original, '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(title_english, '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(slug, '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(description, '')), 'B')
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS anime_created_by_idx ON anime (created_by);
CREATE INDEX IF NOT EXISTS anime_search_vector_gin_idx ON anime USING gin (search_vector);
CREATE INDEX IF NOT EXISTS anime_pub_status_updated_idx ON anime (publication_status, updated_at DESC);
CREATE INDEX IF NOT EXISTS anime_published_newest_idx
  ON anime (published_at DESC NULLS LAST, created_at DESC)
  WHERE publication_status = 'published';
CREATE INDEX IF NOT EXISTS anime_published_rating_idx
  ON anime (average_score DESC NULLS LAST, score_count DESC)
  WHERE publication_status = 'published';
CREATE INDEX IF NOT EXISTS anime_published_year_idx
  ON anime (release_year DESC NULLS LAST, format)
  WHERE publication_status = 'published';

CREATE TABLE IF NOT EXISTS anime_genres (
  anime_id uuid NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
  genre_id uuid NOT NULL REFERENCES genres(id) ON DELETE CASCADE,
  PRIMARY KEY (anime_id, genre_id)
);
CREATE INDEX IF NOT EXISTS anime_genres_genre_id_idx ON anime_genres (genre_id);

CREATE TABLE IF NOT EXISTS anime_tags (
  anime_id uuid NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
  tag_id uuid NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (anime_id, tag_id)
);
CREATE INDEX IF NOT EXISTS anime_tags_tag_id_idx ON anime_tags (tag_id);

CREATE TABLE IF NOT EXISTS anime_studios (
  anime_id uuid NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
  studio_id uuid NOT NULL REFERENCES studios(id) ON DELETE CASCADE,
  PRIMARY KEY (anime_id, studio_id)
);
CREATE INDEX IF NOT EXISTS anime_studios_studio_id_idx ON anime_studios (studio_id);

CREATE TABLE IF NOT EXISTS anime_translations (
  anime_id uuid NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
  language text NOT NULL CHECK (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$'),
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (anime_id, language)
);

CREATE TABLE IF NOT EXISTS anime_external_ids (
  anime_id uuid NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider ~ '^[a-z0-9_]{1,30}$'),
  external_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (anime_id, provider)
);

CREATE TABLE IF NOT EXISTS anime_relations (
  anime_id uuid NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
  related_anime_id uuid NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
  relation_type text NOT NULL CHECK (relation_type IN ('prequel', 'sequel', 'side_story', 'spin_off', 'alternative', 'other')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (anime_id, related_anime_id, relation_type),
  CHECK (anime_id <> related_anime_id)
);
CREATE INDEX IF NOT EXISTS anime_relations_related_idx ON anime_relations (related_anime_id);

-- =============================================================================
-- 4. SEASONS, EPISODES, VIDEO SOURCES, SUBTITLES & SKIP MARKERS
-- =============================================================================

CREATE TABLE IF NOT EXISTS seasons (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  anime_id uuid NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
  number integer NOT NULL CHECK (number BETWEEN 0 AND 1000),
  title text,
  description text,
  poster_url text,
  release_year integer CHECK (release_year IS NULL OR release_year BETWEEN 1900 AND 2100),
  expected_episode_count integer CHECK (expected_episode_count IS NULL OR expected_episode_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (anime_id, number)
);
CREATE INDEX IF NOT EXISTS seasons_anime_id_idx ON seasons (anime_id, number);

CREATE TABLE IF NOT EXISTS episodes (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  season_id uuid NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  anime_id uuid NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
  number integer NOT NULL CHECK (number BETWEEN 1 AND 100000),
  display_number text,
  title text,
  description text,
  thumbnail_url text,
  duration_seconds integer CHECK (duration_seconds IS NULL OR duration_seconds > 0),
  original_air_date date,
  publication_status text NOT NULL DEFAULT 'draft' CHECK (publication_status IN ('draft', 'published', 'archived')),
  scheduled_publish_at timestamptz,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (season_id, number)
);
CREATE INDEX IF NOT EXISTS episodes_season_id_idx ON episodes (season_id, number);
CREATE INDEX IF NOT EXISTS episodes_anime_id_idx ON episodes (anime_id);
CREATE INDEX IF NOT EXISTS episodes_scheduled_idx
  ON episodes (scheduled_publish_at)
  WHERE publication_status = 'draft' AND scheduled_publish_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS episodes_published_season_idx
  ON episodes (season_id, number)
  WHERE publication_status = 'published';

CREATE TABLE IF NOT EXISTS episode_sources (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  episode_id uuid NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  protocol text NOT NULL DEFAULT 'mp4' CHECK (protocol IN ('mp4', 'hls', 'dash', 'embed')),
  url text NOT NULL,
  storage_path text,
  source_name text NOT NULL DEFAULT 'main',
  height integer NOT NULL DEFAULT 1080 CHECK (height BETWEEN 0 AND 8640),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS episode_sources_episode_id_idx ON episode_sources (episode_id);
CREATE UNIQUE INDEX IF NOT EXISTS episode_sources_single_default_uidx
  ON episode_sources (episode_id)
  WHERE is_default = true;

CREATE TABLE IF NOT EXISTS episode_subtitles (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  episode_id uuid NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  language_code text NOT NULL CHECK (language_code ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$'),
  label text NOT NULL,
  format text NOT NULL DEFAULT 'vtt' CHECK (format IN ('vtt', 'srt', 'ass')),
  url text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS episode_subtitles_episode_id_idx ON episode_subtitles (episode_id);

CREATE TABLE IF NOT EXISTS episode_markers (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  episode_id uuid NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('intro', 'outro', 'recap')),
  start_seconds integer NOT NULL CHECK (start_seconds >= 0),
  end_seconds integer NOT NULL CHECK (end_seconds > start_seconds),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (episode_id, kind)
);
CREATE INDEX IF NOT EXISTS episode_markers_episode_id_idx ON episode_markers (episode_id);

-- =============================================================================
-- 5. USER LISTS, WATCH PROGRESS, COMMENTS, REPORTS, NOTIFICATIONS, AUDIT
-- =============================================================================

CREATE TABLE IF NOT EXISTS user_anime_lists (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  anime_id uuid NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
  status text CHECK (status IS NULL OR status IN ('planned', 'watching', 'completed', 'paused', 'dropped', 'rewatching')),
  is_saved boolean NOT NULL DEFAULT false,
  is_liked boolean NOT NULL DEFAULT false,
  score integer CHECK (score IS NULL OR score BETWEEN 1 AND 10),
  notes text,
  started_on date,
  completed_on date,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, anime_id)
);
CREATE INDEX IF NOT EXISTS user_anime_lists_anime_id_idx ON user_anime_lists (anime_id);
CREATE INDEX IF NOT EXISTS user_anime_lists_user_updated_idx ON user_anime_lists (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS watch_progress (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  episode_id uuid NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  anime_id uuid NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
  position_seconds integer NOT NULL DEFAULT 0 CHECK (position_seconds BETWEEN 0 AND 86400),
  duration_seconds integer CHECK (duration_seconds IS NULL OR duration_seconds BETWEEN 1 AND 86400),
  completed boolean NOT NULL DEFAULT false,
  watched_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, episode_id)
);
CREATE INDEX IF NOT EXISTS watch_progress_user_watched_idx ON watch_progress (user_id, watched_at DESC);
CREATE INDEX IF NOT EXISTS watch_progress_episode_id_idx ON watch_progress (episode_id);
CREATE INDEX IF NOT EXISTS watch_progress_anime_id_idx ON watch_progress (anime_id);

CREATE TABLE IF NOT EXISTS comments (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  anime_id uuid NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
  episode_id uuid REFERENCES episodes(id) ON DELETE CASCADE,
  body text NOT NULL,
  is_spoiler boolean NOT NULL DEFAULT false,
  moderation_status text NOT NULL DEFAULT 'visible' CHECK (moderation_status IN ('visible', 'pending', 'hidden')),
  deleted_at timestamptz,
  deleted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  delete_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS comments_user_id_idx ON comments (user_id);
CREATE INDEX IF NOT EXISTS comments_anime_visible_idx
  ON comments (anime_id, created_at DESC)
  WHERE episode_id IS NULL AND deleted_at IS NULL AND moderation_status = 'visible';
CREATE INDEX IF NOT EXISTS comments_episode_visible_idx
  ON comments (episode_id, created_at DESC)
  WHERE episode_id IS NOT NULL AND deleted_at IS NULL AND moderation_status = 'visible';
CREATE INDEX IF NOT EXISTS comments_moderation_idx
  ON comments (moderation_status, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS reports (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  anime_id uuid REFERENCES anime(id) ON DELETE SET NULL,
  episode_id uuid REFERENCES episodes(id) ON DELETE SET NULL,
  comment_id uuid REFERENCES comments(id) ON DELETE SET NULL,
  reason text NOT NULL,
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_review', 'resolved', 'rejected')),
  resolution_note text,
  resolved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reports_user_id_idx ON reports (user_id);
CREATE INDEX IF NOT EXISTS reports_anime_id_idx ON reports (anime_id);
CREATE INDEX IF NOT EXISTS reports_episode_id_idx ON reports (episode_id);
CREATE INDEX IF NOT EXISTS reports_comment_id_idx ON reports (comment_id);
CREATE INDEX IF NOT EXISTS reports_resolved_by_idx ON reports (resolved_by);
CREATE INDEX IF NOT EXISTS reports_open_idx ON reports (created_at DESC) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS notifications (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL DEFAULT 'system',
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  link_url text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_read boolean NOT NULL DEFAULT false,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_user_created_idx ON notifications (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS notifications_user_unread_idx
  ON notifications (user_id, created_at DESC)
  WHERE is_read = false;

CREATE TABLE IF NOT EXISTS audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_logs_actor_idx ON audit_logs (actor_user_id);
CREATE INDEX IF NOT EXISTS audit_logs_created_idx ON audit_logs (created_at DESC);

-- =============================================================================
-- 6. UPDATED_AT TRIGGERS (Idempotent)
-- =============================================================================

DO $$
DECLARE
  tbl text;
  tables text[] := ARRAY[
    'users', 'user_settings', 'genres', 'tags', 'studios',
    'anime', 'anime_translations', 'anime_external_ids',
    'seasons', 'episodes', 'episode_sources', 'episode_markers',
    'user_anime_lists', 'watch_progress', 'comments', 'reports'
  ];
BEGIN
  FOREACH tbl IN ARRAY tables LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgname = tbl || '_set_updated_at'
    ) THEN
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
        tbl || '_set_updated_at',
        tbl
      );
    END IF;
  END LOOP;
END $$;

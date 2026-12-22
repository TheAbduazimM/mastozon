-- =============================================================================
-- MASTAZON PLATFORM — Consolidated PostgreSQL 19 Schema (Contabo AlmaLinux)
-- =============================================================================
-- Usage on AlmaLinux with PostgreSQL 19:
--   sudo -u postgres psql -c "CREATE ROLE mastazon WITH LOGIN PASSWORD 'STRONG_PASSWORD';"
--   sudo -u postgres psql -c "CREATE DATABASE mastazon OWNER mastazon ENCODING 'UTF8';"
--   psql -U mastazon -d mastazon -h 127.0.0.1 -f /var/www/mastazon/deploy/postgres19-almalinux-schema.sql
-- =============================================================================

BEGIN;

-- PostgreSQL 19 has native uuidv7() built in (no contrib/pgcrypto extension needed);
-- expose uuid_generate_v7() wrapper so PG 19 and migration scripts share the same name.
CREATE OR REPLACE FUNCTION uuid_generate_v7()
RETURNS uuid
LANGUAGE sql
VOLATILE
AS $$
  SELECT uuidv7();
$$;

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
-- 1. USERS, AUTH (Google, Yandex ID, Telegram) & SESSIONS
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

CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_uidx ON users (lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_uidx ON users (lower(username)) WHERE username IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_google_sub_uidx ON users (google_sub) WHERE google_sub IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_yandex_id_uidx ON users (yandex_id) WHERE yandex_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_telegram_id_uidx ON users (telegram_id) WHERE telegram_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS users_role_idx ON users (role);
CREATE INDEX IF NOT EXISTS users_banned_idx ON users (created_at DESC) WHERE is_banned = true;

CREATE TABLE IF NOT EXISTS user_settings (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  ui_language text NOT NULL DEFAULT 'ru',
  theme text NOT NULL DEFAULT 'dark' CHECK (theme IN ('dark', 'light', 'system')),
  autoplay_next boolean NOT NULL DEFAULT true,
  skip_intro boolean NOT NULL DEFAULT false,
  preferred_quality integer NOT NULL DEFAULT 0 CHECK (preferred_quality BETWEEN 0 AND 8640),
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
CREATE INDEX IF NOT EXISTS user_sessions_active_idx ON user_sessions (user_id, last_used_at DESC) WHERE revoked_at IS NULL;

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
CREATE INDEX IF NOT EXISTS anime_published_newest_idx ON anime (published_at DESC NULLS LAST, created_at DESC) WHERE publication_status = 'published';
CREATE INDEX IF NOT EXISTS anime_published_rating_idx ON anime (average_score DESC NULLS LAST, score_count DESC) WHERE publication_status = 'published';
CREATE INDEX IF NOT EXISTS anime_published_year_idx ON anime (release_year DESC NULLS LAST, format) WHERE publication_status = 'published';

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
-- 4. SEASONS, EPISODES, SOURCES, SUBTITLES, MARKERS & HLS TRANSCODE QUEUE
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
CREATE INDEX IF NOT EXISTS episodes_scheduled_idx ON episodes (scheduled_publish_at) WHERE publication_status = 'draft' AND scheduled_publish_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS episodes_published_season_idx ON episodes (season_id, number) WHERE publication_status = 'published';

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
CREATE UNIQUE INDEX IF NOT EXISTS episode_sources_single_default_uidx ON episode_sources (episode_id) WHERE is_default = true;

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

CREATE TABLE IF NOT EXISTS video_transcode_jobs (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  episode_id uuid NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  source_id uuid REFERENCES episode_sources(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'ready', 'failed')),
  progress integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  original_filename text NOT NULL,
  input_path text NOT NULL,
  input_size_bytes bigint CHECK (input_size_bytes IS NULL OR input_size_bytes >= 0),
  source_width integer,
  source_height integer,
  duration_seconds integer,
  has_audio boolean NOT NULL DEFAULT true,
  output_dir text NOT NULL,
  master_playlist_path text,
  master_playlist_url text,
  source_name text NOT NULL DEFAULT 'main',
  qualities jsonb NOT NULL DEFAULT '[]'::jsonb,
  delete_source_after boolean NOT NULL DEFAULT true,
  error_message text,
  attempts integer NOT NULL DEFAULT 0,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS video_transcode_jobs_episode_id_idx ON video_transcode_jobs (episode_id, created_at DESC);
CREATE INDEX IF NOT EXISTS video_transcode_jobs_source_id_idx ON video_transcode_jobs (source_id) WHERE source_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS video_transcode_jobs_created_by_idx ON video_transcode_jobs (created_by) WHERE created_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS video_transcode_jobs_pending_queue_idx ON video_transcode_jobs (created_at ASC) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS video_transcode_jobs_processing_idx ON video_transcode_jobs (started_at ASC) WHERE status = 'processing';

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
CREATE INDEX IF NOT EXISTS comments_anime_visible_idx ON comments (anime_id, created_at DESC) WHERE episode_id IS NULL AND deleted_at IS NULL AND moderation_status = 'visible';
CREATE INDEX IF NOT EXISTS comments_episode_visible_idx ON comments (episode_id, created_at DESC) WHERE episode_id IS NOT NULL AND deleted_at IS NULL AND moderation_status = 'visible';
CREATE INDEX IF NOT EXISTS comments_moderation_idx ON comments (moderation_status, created_at DESC) WHERE deleted_at IS NULL;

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
CREATE INDEX IF NOT EXISTS notifications_user_unread_idx ON notifications (user_id, created_at DESC) WHERE is_read = false;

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
-- 6. UPDATED_AT TRIGGERS & MIGRATION TRACKING
-- =============================================================================

-- =============================================================================
-- 6. VOICE ACTING TEAM & EPISODE CAST
-- =============================================================================

CREATE TABLE IF NOT EXISTS team_members (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  username text NOT NULL CHECK (username ~ '^[A-Za-z0-9_.-]{2,40}$'),
  display_name text NOT NULL CHECK (length(trim(display_name)) > 0),
  avatar_url text,
  bio text NOT NULL DEFAULT '',
  role text NOT NULL DEFAULT 'Актёр озвучки',
  roles text[] NOT NULL DEFAULT ARRAY['Актёр озвучки']::text[],
  socials jsonb NOT NULL DEFAULT '{}'::jsonb,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE team_members
  ADD COLUMN IF NOT EXISTS roles text[] NOT NULL DEFAULT ARRAY['Актёр озвучки']::text[];

CREATE UNIQUE INDEX IF NOT EXISTS team_members_username_lower_uidx
  ON team_members (lower(username));
CREATE UNIQUE INDEX IF NOT EXISTS team_members_user_id_uidx
  ON team_members (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_members_sort_idx
  ON team_members (sort_order ASC, lower(display_name) ASC);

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

-- =============================================================================
-- 7. MASTOZON ANALYTICS (VISITORS, CONSENT, SESSIONS, EVENTS, VIDEO, DAILY)
-- =============================================================================

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS can_view_analytics_pii boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS analytics_visitors (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  visitor_key text NOT NULL UNIQUE CHECK (length(visitor_key) BETWEEN 16 AND 128),
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  visit_count integer NOT NULL DEFAULT 1 CHECK (visit_count >= 0),
  page_view_count integer NOT NULL DEFAULT 0 CHECK (page_view_count >= 0),
  first_source text NOT NULL DEFAULT 'direct',
  first_referrer text,
  first_utm_source text,
  first_utm_medium text,
  first_utm_campaign text,
  first_utm_content text,
  first_utm_term text,
  first_short_link_code text,
  country_code text CHECK (country_code IS NULL OR country_code ~ '^[A-Z]{2}$'),
  is_anonymized boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS analytics_visitors_user_idx ON analytics_visitors (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_visitors_first_seen_idx ON analytics_visitors (first_seen_at DESC);
CREATE INDEX IF NOT EXISTS analytics_visitors_last_seen_idx ON analytics_visitors (last_seen_at DESC);
CREATE INDEX IF NOT EXISTS analytics_visitors_country_idx ON analytics_visitors (country_code) WHERE country_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS analytics_consent (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  visitor_id uuid REFERENCES analytics_visitors(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  analytics_allowed boolean NOT NULL DEFAULT false,
  link_history_allowed boolean NOT NULL DEFAULT false,
  geo_allowed boolean NOT NULL DEFAULT false,
  policy_version text NOT NULL DEFAULT '1.0',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS analytics_consent_visitor_uidx ON analytics_consent (visitor_id) WHERE visitor_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_consent_user_idx ON analytics_consent (user_id) WHERE user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS analytics_sessions (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  session_key text NOT NULL UNIQUE CHECK (length(session_key) BETWEEN 12 AND 128),
  visitor_id uuid NOT NULL REFERENCES analytics_visitors(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  duration_seconds integer NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  page_views_count integer NOT NULL DEFAULT 0 CHECK (page_views_count >= 0),
  is_returning boolean NOT NULL DEFAULT false,
  is_authenticated boolean NOT NULL DEFAULT false,
  entry_path text NOT NULL DEFAULT '/',
  exit_path text,
  referrer_url text,
  referrer_host text,
  traffic_source text NOT NULL DEFAULT 'direct',
  utm_source text,
  utm_medium text,
  utm_campaign text,
  utm_content text,
  utm_term text,
  short_link_code text,
  short_link_target text,
  device_type text NOT NULL DEFAULT 'desktop' CHECK (device_type IN ('desktop', 'mobile', 'tablet', 'tv', 'other')),
  browser text NOT NULL DEFAULT 'Unknown',
  os text NOT NULL DEFAULT 'Unknown',
  country_code text CHECK (country_code IS NULL OR country_code ~ '^[A-Z]{2}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS analytics_sessions_started_idx ON analytics_sessions (started_at DESC);
CREATE INDEX IF NOT EXISTS analytics_sessions_visitor_started_idx ON analytics_sessions (visitor_id, started_at DESC);
CREATE INDEX IF NOT EXISTS analytics_sessions_user_started_idx ON analytics_sessions (user_id, started_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_sessions_source_started_idx ON analytics_sessions (traffic_source, started_at DESC);
CREATE INDEX IF NOT EXISTS analytics_sessions_utm_idx ON analytics_sessions (utm_source, utm_campaign, started_at DESC) WHERE utm_source IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_sessions_short_link_idx ON analytics_sessions (short_link_code, started_at DESC) WHERE short_link_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS analytics_events (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  event_uid text NOT NULL UNIQUE CHECK (length(event_uid) BETWEEN 8 AND 128),
  visitor_id uuid NOT NULL REFERENCES analytics_visitors(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES analytics_sessions(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  event_type text NOT NULL CHECK (event_type IN (
    'page_view', 'session_start', 'session_end', 'page_leave',
    'registration', 'login', 'logout', 'return_visit', 'profile_view',
    'anime_view', 'episode_view', 'actor_view', 'trailer_view',
    'video_start', 'video_pause', 'video_resume', 'video_seek',
    'video_progress', 'video_25_percent', 'video_50_percent',
    'video_75_percent', 'video_90_percent', 'video_complete'
  )),
  path text NOT NULL DEFAULT '/',
  entity_type text,
  entity_id text,
  entity_label text,
  device_type text NOT NULL DEFAULT 'desktop',
  traffic_source text NOT NULL DEFAULT 'direct',
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS analytics_events_occurred_idx ON analytics_events (occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_events_type_occurred_idx ON analytics_events (event_type, occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_events_user_occurred_idx ON analytics_events (user_id, occurred_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_events_entity_idx ON analytics_events (entity_type, entity_id, occurred_at DESC) WHERE entity_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS analytics_page_views (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  event_uid text NOT NULL UNIQUE CHECK (length(event_uid) BETWEEN 8 AND 128),
  visitor_id uuid NOT NULL REFERENCES analytics_visitors(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES analytics_sessions(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  path text NOT NULL,
  page_title text,
  content_type text NOT NULL DEFAULT 'page' CHECK (content_type IN ('page', 'anime', 'episode', 'actor', 'profile', 'trailer')),
  content_id text,
  content_title text,
  referrer_host text,
  traffic_source text NOT NULL DEFAULT 'direct',
  utm_source text,
  utm_campaign text,
  duration_seconds integer NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS analytics_page_views_occurred_idx ON analytics_page_views (occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_page_views_path_occurred_idx ON analytics_page_views (path, occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_page_views_content_idx ON analytics_page_views (content_type, content_id, occurred_at DESC) WHERE content_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_page_views_user_occurred_idx ON analytics_page_views (user_id, occurred_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_page_views_session_idx ON analytics_page_views (session_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS analytics_video_events (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  event_uid text NOT NULL UNIQUE CHECK (length(event_uid) BETWEEN 8 AND 128),
  playback_id text NOT NULL CHECK (length(playback_id) BETWEEN 8 AND 128),
  video_id text NOT NULL,
  anime_id uuid REFERENCES anime(id) ON DELETE SET NULL,
  episode_id uuid REFERENCES episodes(id) ON DELETE SET NULL,
  visitor_id uuid NOT NULL REFERENCES analytics_visitors(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES analytics_sessions(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  event_type text NOT NULL CHECK (event_type IN (
    'video_start', 'video_pause', 'video_resume', 'video_seek',
    'video_progress', 'video_25_percent', 'video_50_percent',
    'video_75_percent', 'video_90_percent', 'video_complete'
  )),
  position_seconds integer NOT NULL DEFAULT 0 CHECK (position_seconds >= 0),
  duration_seconds integer NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  percent_watched numeric(5,2) NOT NULL DEFAULT 0 CHECK (percent_watched BETWEEN 0 AND 100),
  watched_delta_seconds integer NOT NULL DEFAULT 0 CHECK (watched_delta_seconds >= 0),
  is_replay boolean NOT NULL DEFAULT false,
  device_type text NOT NULL DEFAULT 'desktop',
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS analytics_video_events_occurred_idx ON analytics_video_events (occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_video_events_video_occurred_idx ON analytics_video_events (video_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_video_events_episode_type_idx ON analytics_video_events (episode_id, event_type, occurred_at DESC) WHERE episode_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_video_events_visitor_video_idx ON analytics_video_events (visitor_id, video_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_video_events_user_occurred_idx ON analytics_video_events (user_id, occurred_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_video_events_playback_idx ON analytics_video_events (playback_id);

CREATE TABLE IF NOT EXISTS analytics_daily_stats (
  stat_date date PRIMARY KEY,
  unique_visitors integer NOT NULL DEFAULT 0,
  total_sessions integer NOT NULL DEFAULT 0,
  page_views integer NOT NULL DEFAULT 0,
  new_visitors integer NOT NULL DEFAULT 0,
  returning_visitors integer NOT NULL DEFAULT 0,
  authenticated_visitors integer NOT NULL DEFAULT 0,
  anonymous_visitors integer NOT NULL DEFAULT 0,
  new_registrations integer NOT NULL DEFAULT 0,
  avg_session_duration_seconds integer NOT NULL DEFAULT 0,
  avg_pages_per_session numeric(6,2) NOT NULL DEFAULT 0,
  video_starts integer NOT NULL DEFAULT 0,
  video_completes integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE
  tbl text;
  tables text[] := ARRAY[
    'users', 'user_settings', 'genres', 'tags', 'studios',
    'anime', 'anime_translations', 'anime_external_ids',
    'seasons', 'episodes', 'episode_sources', 'episode_markers',
    'video_transcode_jobs', 'user_anime_lists', 'watch_progress',
    'comments', 'reports', 'team_members',
    'analytics_visitors', 'analytics_consent', 'analytics_sessions', 'analytics_daily_stats'
  ];
BEGIN
  FOREACH tbl IN ARRAY tables LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = tbl || '_set_updated_at') THEN
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
        tbl || '_set_updated_at', tbl
      );
    END IF;
  END LOOP;
END $$;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO schema_migrations (version) VALUES
  ('001_initial_schema.sql'),
  ('002_hls_transcoding.sql'),
  ('003_team_and_cast.sql'),
  ('004_team_roles_array.sql'),
  ('005_mastozon_analytics.sql')
ON CONFLICT (version) DO NOTHING;

-- =============================================================================
-- 7. BASE TAXONOMY SEED (GENRES & TAGS)
-- =============================================================================

INSERT INTO genres (slug, name_ru, name_uz, name_en) VALUES
  ('action', 'Экшен', 'Jangari', 'Action'),
  ('adventure', 'Приключения', 'Sarguzasht', 'Adventure'),
  ('comedy', 'Комедия', 'Komediya', 'Comedy'),
  ('drama', 'Драма', 'Drama', 'Drama'),
  ('fantasy', 'Фэнтези', 'Fantastika', 'Fantasy'),
  ('horror', 'Ужасы', 'Dahshat', 'Horror'),
  ('mystery', 'Детектив', 'Sirli', 'Mystery'),
  ('romance', 'Романтика', 'Romantika', 'Romance'),
  ('sci-fi', 'Научная фантастика', 'Ilmiy fantastika', 'Sci-Fi'),
  ('slice-of-life', 'Повседневность', 'Kundalik hayot', 'Slice of Life'),
  ('sports', 'Спорт', 'Sport', 'Sports'),
  ('thriller', 'Триллер', 'Triller', 'Thriller')
ON CONFLICT (slug) DO NOTHING;

INSERT INTO tags (slug, name_ru, name_uz, name_en, is_spoiler) VALUES
  ('supernatural', 'Сверхъестественное', 'G''ayritabiiy', 'Supernatural', false),
  ('isekai', 'Исекай', 'Isekay', 'Isekai', false),
  ('school', 'Школа', 'Maktab', 'School', false),
  ('mecha', 'Меха', 'Mexa', 'Mecha', false),
  ('psychological', 'Психологическое', 'Psixologik', 'Psychological', false),
  ('time-loop', 'Петля времени', 'Vaqt halqasi', 'Time Loop', true)
ON CONFLICT (slug) DO NOTHING;

COMMIT;

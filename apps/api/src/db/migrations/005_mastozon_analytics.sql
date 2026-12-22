-- =============================================================================
-- 005_mastozon_analytics.sql — Full first-party Mastozon Analytics schema
-- =============================================================================

BEGIN;

-- Per-admin PII access control for individual user analytics cards
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS can_view_analytics_pii boolean NOT NULL DEFAULT false;

-- Grant PII access to the earliest existing admin if no admin has it yet
UPDATE users
SET can_view_analytics_pii = true
WHERE id = (
  SELECT id FROM users WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1
)
AND NOT EXISTS (SELECT 1 FROM users WHERE can_view_analytics_pii = true);

-- 1. First-party pseudonymous visitors (no IP-as-ID, no fingerprinting)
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

CREATE INDEX IF NOT EXISTS analytics_visitors_user_idx
  ON analytics_visitors (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_visitors_first_seen_idx
  ON analytics_visitors (first_seen_at DESC);
CREATE INDEX IF NOT EXISTS analytics_visitors_last_seen_idx
  ON analytics_visitors (last_seen_at DESC);
CREATE INDEX IF NOT EXISTS analytics_visitors_country_idx
  ON analytics_visitors (country_code) WHERE country_code IS NOT NULL;

-- 2. Consent preferences & opt-out tracking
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

CREATE UNIQUE INDEX IF NOT EXISTS analytics_consent_visitor_uidx
  ON analytics_consent (visitor_id) WHERE visitor_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_consent_user_idx
  ON analytics_consent (user_id) WHERE user_id IS NOT NULL;

-- 3. User sessions (configurable inactivity window, cross-page continuity)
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

CREATE INDEX IF NOT EXISTS analytics_sessions_started_idx
  ON analytics_sessions (started_at DESC);
CREATE INDEX IF NOT EXISTS analytics_sessions_visitor_started_idx
  ON analytics_sessions (visitor_id, started_at DESC);
CREATE INDEX IF NOT EXISTS analytics_sessions_user_started_idx
  ON analytics_sessions (user_id, started_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_sessions_source_started_idx
  ON analytics_sessions (traffic_source, started_at DESC);
CREATE INDEX IF NOT EXISTS analytics_sessions_utm_idx
  ON analytics_sessions (utm_source, utm_campaign, started_at DESC) WHERE utm_source IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_sessions_short_link_idx
  ON analytics_sessions (short_link_code, started_at DESC) WHERE short_link_code IS NOT NULL;

-- 4. Unified deduplicated event log (retention-prunable via occurred_at)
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

CREATE INDEX IF NOT EXISTS analytics_events_occurred_idx
  ON analytics_events (occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_events_type_occurred_idx
  ON analytics_events (event_type, occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_events_user_occurred_idx
  ON analytics_events (user_id, occurred_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_events_entity_idx
  ON analytics_events (entity_type, entity_id, occurred_at DESC) WHERE entity_id IS NOT NULL;

-- 5. Normalized page views & content views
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

CREATE INDEX IF NOT EXISTS analytics_page_views_occurred_idx
  ON analytics_page_views (occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_page_views_path_occurred_idx
  ON analytics_page_views (path, occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_page_views_content_idx
  ON analytics_page_views (content_type, content_id, occurred_at DESC) WHERE content_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_page_views_user_occurred_idx
  ON analytics_page_views (user_id, occurred_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_page_views_session_idx
  ON analytics_page_views (session_id, occurred_at DESC);

-- 6. Dedicated normalized video player telemetry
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

CREATE INDEX IF NOT EXISTS analytics_video_events_occurred_idx
  ON analytics_video_events (occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_video_events_video_occurred_idx
  ON analytics_video_events (video_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_video_events_episode_type_idx
  ON analytics_video_events (episode_id, event_type, occurred_at DESC) WHERE episode_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_video_events_visitor_video_idx
  ON analytics_video_events (visitor_id, video_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_video_events_user_occurred_idx
  ON analytics_video_events (user_id, occurred_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS analytics_video_events_playback_idx
  ON analytics_video_events (playback_id);

-- 7. Pre-aggregated daily stats rollup (retains long-term history after raw pruning)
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

COMMIT;

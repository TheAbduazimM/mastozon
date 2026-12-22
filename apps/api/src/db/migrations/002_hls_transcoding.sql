-- =============================================================================
-- MASTAZON — Migration 002: HLS Video Transcoding & ABR Job Queue
-- Tracks uploaded master video files, FFmpeg single-pass HLS transcoding
-- progress (0..100%), generated qualities, master.m3u8 path, and failures.
-- =============================================================================

CREATE TABLE IF NOT EXISTS video_transcode_jobs (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  episode_id uuid NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  source_id uuid REFERENCES episode_sources(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,

  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'ready', 'failed')),
  progress integer NOT NULL DEFAULT 0
    CHECK (progress BETWEEN 0 AND 100),

  -- Uploaded source file info
  original_filename text NOT NULL,
  input_path text NOT NULL,
  input_size_bytes bigint CHECK (input_size_bytes IS NULL OR input_size_bytes >= 0),
  source_width integer,
  source_height integer,
  duration_seconds integer,
  has_audio boolean NOT NULL DEFAULT true,

  -- HLS output metadata
  output_dir text NOT NULL,
  master_playlist_path text,
  master_playlist_url text,
  source_name text NOT NULL DEFAULT 'main',
  qualities jsonb NOT NULL DEFAULT '[]'::jsonb,
  delete_source_after boolean NOT NULL DEFAULT true,

  -- Diagnostics & lifecycle timestamps
  error_message text,
  attempts integer NOT NULL DEFAULT 0,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Dedicated indexes on all foreign keys
CREATE INDEX IF NOT EXISTS video_transcode_jobs_episode_id_idx
  ON video_transcode_jobs (episode_id, created_at DESC);
CREATE INDEX IF NOT EXISTS video_transcode_jobs_source_id_idx
  ON video_transcode_jobs (source_id) WHERE source_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS video_transcode_jobs_created_by_idx
  ON video_transcode_jobs (created_by) WHERE created_by IS NOT NULL;

-- Partial FIFO queue index for fast FOR UPDATE SKIP LOCKED worker polling
CREATE INDEX IF NOT EXISTS video_transcode_jobs_pending_queue_idx
  ON video_transcode_jobs (created_at ASC)
  WHERE status = 'pending';

-- Partial index for active jobs recovery / monitoring
CREATE INDEX IF NOT EXISTS video_transcode_jobs_processing_idx
  ON video_transcode_jobs (started_at ASC)
  WHERE status = 'processing';

-- updated_at trigger (idempotent)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'video_transcode_jobs_set_updated_at'
  ) THEN
    CREATE TRIGGER video_transcode_jobs_set_updated_at
      BEFORE UPDATE ON video_transcode_jobs
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();
  END IF;
END $$;

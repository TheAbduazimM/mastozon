import { execFile, spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from '../config.js';
import { pool, withTransaction } from '../db/pool.js';
import { recordAudit } from './auditService.js';
import { MEDIA_SUBDIRS, removeMediaFileIfExists } from './mediaService.js';

const execFileAsync = promisify(execFile);

/**
 * Adaptive bitrate ladder tuned for anime & high-detail video.
 * Single-pass FFmpeg encoding keeps 6-second keyframes aligned across all tiers.
 */
export const HLS_RENDITIONS = [
  { name: '1080p', height: 1080, videoBitrate: '4500k', maxrate: '5000k', bufsize: '9000k', audioBitrate: '192k', profile: 'high', level: '4.1' },
  { name: '720p',  height: 720,  videoBitrate: '2500k', maxrate: '2800k', bufsize: '5000k', audioBitrate: '128k', profile: 'main', level: '4.0' },
  { name: '480p',  height: 480,  videoBitrate: '1200k', maxrate: '1400k', bufsize: '2400k', audioBitrate: '128k', profile: 'main', level: '3.1' },
  { name: '360p',  height: 360,  videoBitrate: '750k',  maxrate: '900k',  bufsize: '1500k', audioBitrate: '96k',  profile: 'main', level: '3.0' },
  { name: '240p',  height: 240,  videoBitrate: '400k',  maxrate: '480k',  bufsize: '800k',  audioBitrate: '64k',  profile: 'baseline', level: '3.0' },
];

/**
 * Selects renditions without upscaling above the source video height.
 * If sourceHeight is unknown or >= 1080, returns all 5 tiers (1080p..240p).
 */
export function selectRenditions(sourceHeight, { allowUpscale = false } = {}) {
  if (allowUpscale || !sourceHeight || sourceHeight >= 1080) {
    return [...HLS_RENDITIONS];
  }
  const filtered = HLS_RENDITIONS.filter((r) => r.height <= sourceHeight);
  return filtered.length > 0 ? filtered : [HLS_RENDITIONS[HLS_RENDITIONS.length - 1]];
}

/**
 * Probes input video using ffprobe to get dimensions, duration, and audio presence.
 */
export async function probeVideo(inputPath) {
  const { stdout } = await execFileAsync(
    config.ffprobeBin,
    [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      inputPath,
    ],
    { maxBuffer: 10 * 1024 * 1024 }
  );

  const info = JSON.parse(stdout || '{}');
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  if (!videoStream) {
    throw new Error('Uploaded file does not contain a valid video stream');
  }

  const rawDuration = Number(info.format?.duration || videoStream.duration || 0);
  return {
    width: Number(videoStream.width) || null,
    height: Number(videoStream.height) || null,
    durationSeconds: Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration) : null,
    hasAudio: Boolean(audioStream),
  };
}

/**
 * Builds the single-pass FFmpeg command arguments for multi-bitrate HLS (6s .ts segments + master.m3u8).
 * Run FFmpeg with `cwd: outputDir` so master.m3u8 references clean relative paths (e.g. `1080p/index.m3u8`).
 */
export function buildFfmpegHlsArgs({
  inputPath,
  renditions = HLS_RENDITIONS,
  hasAudio = true,
  segmentSeconds = config.hlsSegmentSeconds,
  preset = config.hlsFfmpegPreset,
  threads = config.hlsFfmpegThreads,
}) {
  const count = renditions.length;
  let filterComplex;

  if (count === 1) {
    filterComplex = `[0:v]scale=w=-2:h=${renditions[0].height}:flags=lanczos,format=yuv420p[v0out]`;
  } else {
    const splitOutputs = renditions.map((_, i) => `[v${i}]`).join('');
    const scaleChains = renditions.map(
      (r, i) => `[v${i}]scale=w=-2:h=${r.height}:flags=lanczos,format=yuv420p[v${i}out]`
    );
    filterComplex = `[0:v]split=${count}${splitOutputs};${scaleChains.join(';')}`;
  }

  const args = [
    '-y',
    '-hide_banner',
    '-loglevel', 'error',
    '-progress', 'pipe:1',
    '-nostats',
    '-i', inputPath,
    '-filter_complex', filterComplex,
  ];

  if (threads > 0) {
    args.push('-threads', String(threads));
  }

  // Video & audio codec settings per quality tier
  for (let i = 0; i < count; i += 1) {
    const r = renditions[i];
    args.push(
      '-map', `[v${i}out]`,
      `-c:v:${i}`, 'libx264',
      `-preset:v:${i}`, preset,
      `-profile:v:${i}`, r.profile,
      `-level:v:${i}`, r.level,
      `-b:v:${i}`, r.videoBitrate,
      `-maxrate:v:${i}`, r.maxrate,
      `-bufsize:v:${i}`, r.bufsize
    );

    if (hasAudio) {
      args.push(
        '-map', '0:a:0',
        `-c:a:${i}`, 'aac',
        `-b:a:${i}`, r.audioBitrate,
        `-ar:a:${i}`, '48000',
        `-ac:a:${i}`, '2'
      );
    }
  }

  // Keyframe alignment across ALL variants at exact segment boundaries (prevents ABR stutter)
  args.push(
    '-sc_threshold', '0',
    '-force_key_frames', `expr:gte(t,n_forced*${segmentSeconds})`
  );

  const varStreamMap = renditions
    .map((r, i) => (hasAudio ? `v:${i},a:${i},name:${r.name}` : `v:${i},name:${r.name}`))
    .join(' ');

  // HLS muxer options
  args.push(
    '-f', 'hls',
    '-hls_time', String(segmentSeconds),
    '-hls_playlist_type', 'vod',
    '-hls_flags', 'independent_segments',
    '-hls_segment_type', 'mpegts',
    '-hls_segment_filename', '%v/seg_%04d.ts',
    '-master_pl_name', 'master.m3u8',
    '-var_stream_map', varStreamMap,
    '%v/index.m3u8'
  );

  return args;
}

/**
 * Enqueues a newly uploaded video file into PostgreSQL for background HLS transcoding.
 */
export async function enqueueHlsTranscodeJob({
  episodeId,
  createdBy,
  originalFilename,
  inputPath,
  inputSizeBytes,
  sourceName = 'main',
  deleteSourceAfter = config.hlsDeleteSourceAfter,
}) {
  const res = await pool.query(
    `INSERT INTO video_transcode_jobs (
       episode_id, created_by, status, progress,
       original_filename, input_path, input_size_bytes,
       output_dir, source_name, delete_source_after
     )
     VALUES ($1, $2, 'pending', 0, $3, $4, $5, '', $6, $7)
     RETURNING *`,
    [episodeId, createdBy || null, originalFilename, inputPath, inputSizeBytes ?? null, sourceName, deleteSourceAfter]
  );

  const job = res.rows[0];
  const outputDir = path.join(MEDIA_SUBDIRS.hls, job.id);
  const updated = await pool.query(
    `UPDATE video_transcode_jobs SET output_dir = $2 WHERE id = $1 RETURNING *`,
    [job.id, outputDir]
  );

  // Trigger worker immediately without blocking HTTP 202 response
  setImmediate(() => worker.kick());
  return updated.rows[0];
}

function runFfmpegWithProgress({ args, cwd, durationSeconds, onProgress }) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.ffmpegBin, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderrBuf = '';
    let stdoutBuf = '';
    let lastReportedPct = -1;
    let lastReportTime = 0;

    child.stderr.on('data', (chunk) => {
      stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-4000);
    });

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';

      for (const line of lines) {
        if (!durationSeconds || durationSeconds <= 0) continue;
        // FFmpeg reports out_time_us (microseconds) or out_time_ms (also microseconds in FFmpeg!)
        const m = line.match(/^out_time_(?:us|ms)=(\d+)$/);
        if (m) {
          const outSec = Number(m[1]) / 1_000_000;
          const pct = Math.max(0, Math.min(99, Math.round((outSec / durationSeconds) * 100)));
          const now = Date.now();
          if (pct > lastReportedPct && (pct - lastReportedPct >= 2 || now - lastReportTime >= 2000)) {
            lastReportedPct = pct;
            lastReportTime = now;
            onProgress(pct);
          }
        }
      }
    });

    child.on('error', (err) => {
      reject(new Error(`Failed to spawn ffmpeg (${config.ffmpegBin}): ${err.message}`));
    });

    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg exited with code ${code}: ${stderrBuf.trim() || 'unknown error'}`));
    });
  });
}

async function processTranscodeJob(job) {
  const outputDir = job.output_dir || path.join(MEDIA_SUBDIRS.hls, job.id);
  try {
    const meta = await probeVideo(job.input_path);
    const renditions = selectRenditions(meta.height);
    const qualityNames = renditions.map((r) => r.name);

    await pool.query(
      `UPDATE video_transcode_jobs
       SET source_width = $2, source_height = $3, duration_seconds = $4,
           has_audio = $5, qualities = $6::jsonb, progress = 1
       WHERE id = $1`,
      [job.id, meta.width, meta.height, meta.durationSeconds, meta.hasAudio, JSON.stringify(qualityNames)]
    );

    // Pre-create outputDir and every quality subdirectory (%v) before running FFmpeg
    await fsp.mkdir(outputDir, { recursive: true });
    for (const r of renditions) {
      await fsp.mkdir(path.join(outputDir, r.name), { recursive: true });
    }

    const ffmpegArgs = buildFfmpegHlsArgs({
      inputPath: job.input_path,
      renditions,
      hasAudio: meta.hasAudio,
    });

    await runFfmpegWithProgress({
      args: ffmpegArgs,
      cwd: outputDir,
      durationSeconds: meta.durationSeconds,
      onProgress: (pct) => {
        pool
          .query('UPDATE video_transcode_jobs SET progress = $2 WHERE id = $1', [job.id, pct])
          .catch(() => {});
      },
    });

    const masterRelative = `/media/hls/${job.id}/master.m3u8`;
    const masterUrl = `${config.apiPublicUrl}${masterRelative}`;
    const masterDiskPath = path.join(outputDir, 'master.m3u8');

    // Verify master.m3u8 actually exists on disk
    await fsp.access(masterDiskPath);

    const maxHeight = renditions[0]?.height || 1080;

    // Atomically register the new HLS source in episode_sources and mark job ready
    await withTransaction(async (client) => {
      await client.query(
        'UPDATE episode_sources SET is_default = false WHERE episode_id = $1',
        [job.episode_id]
      );

      const srcIns = await client.query(
        `INSERT INTO episode_sources (episode_id, protocol, url, storage_path, source_name, height, is_default)
         VALUES ($1, 'hls', $2, $3, $4, $5, true)
         RETURNING id`,
        [job.episode_id, masterUrl, outputDir, job.source_name || 'main', maxHeight]
      );
      const sourceId = srcIns.rows[0].id;

      if (meta.durationSeconds) {
        await client.query(
          `UPDATE episodes SET duration_seconds = COALESCE(duration_seconds, $2) WHERE id = $1`,
          [job.episode_id, meta.durationSeconds]
        );
      }

      await client.query(
        `UPDATE video_transcode_jobs
         SET status = 'ready',
             progress = 100,
             source_id = $2,
             master_playlist_path = $3,
             master_playlist_url = $4,
             error_message = NULL,
             finished_at = now()
         WHERE id = $1`,
        [job.id, sourceId, masterRelative, masterUrl]
      );

      await recordAudit(client, {
        actorUserId: job.created_by,
        action: 'hls.transcode_ready',
        entityType: 'episode_source',
        entityId: sourceId,
        details: { job_id: job.id, episode_id: job.episode_id, qualities: qualityNames },
      });
    });

    // Optional cleanup of heavy master MP4 after successful HLS conversion
    if (job.delete_source_after) {
      await removeMediaFileIfExists(job.input_path);
    }

    console.log(`[HLS] Job ${job.id} ready (${qualityNames.join(', ')}) -> ${masterRelative}`);
  } catch (err) {
    console.error(`[HLS] Job ${job.id} failed:`, err.message);
    await pool
      .query(
        `UPDATE video_transcode_jobs
         SET status = 'failed',
             error_message = $2,
             finished_at = now()
         WHERE id = $1`,
        [job.id, String(err.message || err).slice(0, 4000)]
      )
      .catch(() => {});

    // Clean partial HLS output on failure while leaving source intact for debugging/retry
    await fsp.rm(outputDir, { recursive: true, force: true }).catch(() => {});
  }
}

class HlsTranscodeWorker {
  constructor() {
    this.activeCount = 0;
    this.timer = null;
    this.stopped = false;
  }

  async claimNextJob() {
    const res = await pool.query(`
      UPDATE video_transcode_jobs
      SET status = 'processing',
          started_at = now(),
          attempts = attempts + 1,
          error_message = NULL
      WHERE id = (
        SELECT id
        FROM video_transcode_jobs
        WHERE status = 'pending'
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING *
    `);
    return res.rows[0] || null;
  }

  async kick() {
    if (this.stopped || !config.hlsEnabled) return;
    while (this.activeCount < config.hlsConcurrency) {
      let job;
      try {
        job = await this.claimNextJob();
      } catch (err) {
        // DB may not be migrated yet or temporarily unreachable
        return;
      }
      if (!job) return;

      this.activeCount += 1;
      processTranscodeJob(job)
        .finally(() => {
          this.activeCount -= 1;
          if (!this.stopped) setImmediate(() => this.kick());
        });
    }
  }

  async recoverStaleJobs() {
    // Re-queue jobs left in 'processing' after an unclean server restart
    await pool
      .query(
        `UPDATE video_transcode_jobs
         SET status = CASE WHEN attempts < 3 THEN 'pending' ELSE 'failed' END,
             error_message = CASE WHEN attempts < 3 THEN NULL ELSE 'Worker crashed repeatedly' END
         WHERE status = 'processing'`
      )
      .catch(() => {});
  }

  start() {
    if (!config.hlsEnabled || this.timer) return;
    this.stopped = false;
    this.recoverStaleJobs().then(() => this.kick());
    this.timer = setInterval(() => {
      this.kick();
    }, config.hlsPollIntervalMs);
    this.timer.unref();
    console.log(
      `[HLS] Transcode worker started (concurrency=${config.hlsConcurrency}, segment=${config.hlsSegmentSeconds}s, preset=${config.hlsFfmpegPreset})`
    );
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export const worker = new HlsTranscodeWorker();

export function startHlsTranscodeWorker() {
  worker.start();
  return worker;
}

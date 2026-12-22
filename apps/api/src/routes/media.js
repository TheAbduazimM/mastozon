import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { pool } from '../db/pool.js';
import { ApiError, asyncHandler } from '../middleware/errorHandler.js';
import { MEDIA_SUBDIRS, safeResolveMediaPath, streamVideoWithRange } from '../services/mediaService.js';
import { verifyPreviewToken } from '../services/tokenService.js';

const router = Router();

const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

function serveImage(category) {
  return asyncHandler(async (req, res) => {
    const fullPath = safeResolveMediaPath(category, req.params.filename);
    if (!fs.existsSync(fullPath)) {
      throw new ApiError(404, 'IMAGE_NOT_FOUND', 'Image not found');
    }
    const ext = req.params.filename.split('.').pop()?.toLowerCase() || '';
    res.setHeader('Content-Type', MIME_BY_EXT[ext] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    fs.createReadStream(fullPath).pipe(res);
  });
}

router.get('/images/:filename', serveImage('images'));
router.get('/avatars/:filename', serveImage('avatars'));

router.get(
  '/videos/:filename',
  asyncHandler(async (req, res) => {
    const fullPath = safeResolveMediaPath('videos', req.params.filename);
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    streamVideoWithRange(req, res, fullPath);
  })
);

// HLS delivery fallback (for dev / direct Node serving; Nginx can serve directly in prod)
// Serves /media/hls/:jobId/master.m3u8 and /media/hls/:jobId/:quality/(index.m3u8|seg_XXXX.ts)
router.get(
  '/hls/:jobId/*',
  asyncHandler(async (req, res) => {
    const jobId = req.params.jobId;
    const relPath = req.params[0] || '';
    if (!/^[a-fA-F0-9-]{36}$/.test(jobId)) {
      throw new ApiError(400, 'INVALID_HLS_ID', 'Invalid HLS stream ID');
    }
    if (!/^[a-zA-Z0-9._/-]+$/.test(relPath) || relPath.includes('..')) {
      throw new ApiError(400, 'INVALID_HLS_PATH', 'Invalid HLS file path');
    }

    const baseDir = path.resolve(MEDIA_SUBDIRS.hls, jobId);
    const targetPath = path.resolve(baseDir, relPath);
    if (!targetPath.startsWith(baseDir + path.sep) || !fs.existsSync(targetPath)) {
      throw new ApiError(404, 'HLS_FILE_NOT_FOUND', 'HLS playlist or segment not found');
    }

    const ext = path.extname(targetPath).toLowerCase();
    if (ext === '.m3u8') {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=60');
    } else if (ext === '.ts') {
      res.setHeader('Content-Type', 'video/mp2t');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      throw new ApiError(403, 'FORBIDDEN_FILE_TYPE', 'Unsupported HLS asset extension');
    }

    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    fs.createReadStream(targetPath).pipe(res);
  })
);

// Signed 5-minute video preview endpoint for admin sources
router.get(
  '/preview/:token',
  asyncHandler(async (req, res) => {
    const sourceId = verifyPreviewToken(req.params.token);
    const srcRes = await pool.query(
      'SELECT id, url, storage_path, protocol FROM episode_sources WHERE id = $1',
      [sourceId]
    );
    if (srcRes.rowCount === 0) {
      throw new ApiError(404, 'SOURCE_NOT_FOUND', 'Video source not found');
    }
    const src = srcRes.rows[0];
    if (src.storage_path && fs.existsSync(src.storage_path)) {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      return streamVideoWithRange(req, res, src.storage_path);
    }
    return res.redirect(302, src.url);
  })
);

export default router;

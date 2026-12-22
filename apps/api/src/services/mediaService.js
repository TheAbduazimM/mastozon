import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import multer from 'multer';
import { config } from '../config.js';
import { ApiError } from '../middleware/errorHandler.js';

export const MEDIA_SUBDIRS = {
  images: path.join(config.mediaDir, 'images'),
  avatars: path.join(config.mediaDir, 'avatars'),
  videos: path.join(config.mediaDir, 'videos'),
  uploads: path.join(config.mediaDir, 'uploads'),
  hls: path.join(config.mediaDir, 'hls'),
};

export async function ensureMediaDirs() {
  for (const dir of Object.values(MEDIA_SUBDIRS)) {
    await fsp.mkdir(dir, { recursive: true });
  }
}

/**
 * Inspect magic bytes to strictly accept only PNG, JPEG, or WebP.
 */
export function detectImageFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return { ext: 'png', mime: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

export async function detectMp4File(filePath) {
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await fh.read(buf, 0, 16, 0);
    if (bytesRead < 12) return false;
    return buf.subarray(4, 8).toString('ascii') === 'ftyp';
  } finally {
    await fh.close();
  }
}

export const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.maxImageBytes,
    files: 1,
  },
});

export const videoUpload = multer({
  storage: multer.diskStorage({
    destination(_req, _file, cb) {
      fs.mkdirSync(MEDIA_SUBDIRS.videos, { recursive: true });
      cb(null, MEDIA_SUBDIRS.videos);
    },
    filename(_req, _file, cb) {
      cb(null, `${crypto.randomUUID()}.mp4`);
    },
  }),
  limits: {
    fileSize: config.maxVideoBytes,
    files: 1,
  },
});

const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.mkv', '.mov', '.webm', '.m4v', '.ts']);

export const hlsSourceUpload = multer({
  storage: multer.diskStorage({
    destination(_req, _file, cb) {
      fs.mkdirSync(MEDIA_SUBDIRS.uploads, { recursive: true });
      cb(null, MEDIA_SUBDIRS.uploads);
    },
    filename(_req, file, cb) {
      const rawExt = path.extname(file.originalname || '.mp4').toLowerCase();
      const safeExt = ALLOWED_VIDEO_EXTS.has(rawExt) ? rawExt : '.mp4';
      cb(null, `${crypto.randomUUID()}${safeExt}`);
    },
  }),
  fileFilter(_req, file, cb) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const okMime = /^video\//.test(file.mimetype || '') || file.mimetype === 'application/octet-stream';
    if (!okMime && !ALLOWED_VIDEO_EXTS.has(ext)) {
      return cb(new ApiError(400, 'UNSUPPORTED_VIDEO', 'Only MP4, MKV, MOV, or WebM video files are supported'));
    }
    return cb(null, true);
  },
  limits: {
    fileSize: config.maxVideoBytes,
    files: 1,
  },
});

export async function saveValidatedImage(file, category = 'images') {
  if (!file || !file.buffer) {
    throw new ApiError(400, 'FILE_REQUIRED', 'Image file is required');
  }
  const detected = detectImageFormat(file.buffer);
  if (!detected) {
    throw new ApiError(400, 'UNSUPPORTED_IMAGE', 'Only PNG, JPEG, and WebP images are supported');
  }

  await ensureMediaDirs();
  const dir = category === 'avatars' ? MEDIA_SUBDIRS.avatars : MEDIA_SUBDIRS.images;
  const filename = `${crypto.randomUUID()}.${detected.ext}`;
  const fullPath = path.join(dir, filename);
  await fsp.writeFile(fullPath, file.buffer);

  const relativePath = `/media/${category === 'avatars' ? 'avatars' : 'images'}/${filename}`;
  return {
    filename,
    mime: detected.mime,
    size: file.buffer.length,
    relativePath,
    url: `${config.apiPublicUrl}${relativePath}`,
  };
}

export async function removeMediaFileIfExists(storagePath) {
  if (!storagePath) return;
  try {
    const resolved = path.resolve(storagePath);
    if (!resolved.startsWith(path.resolve(config.mediaDir))) return;
    await fsp.rm(resolved, { recursive: true, force: true });
  } catch {
    // ignore missing files
  }
}

export function safeResolveMediaPath(category, filename) {
  if (!/^[a-zA-Z0-9._-]+$/.test(filename)) {
    throw new ApiError(400, 'INVALID_FILENAME', 'Invalid media filename');
  }
  const dir = MEDIA_SUBDIRS[category];
  if (!dir) {
    throw new ApiError(404, 'NOT_FOUND', 'Media category not found');
  }
  const fullPath = path.resolve(dir, filename);
  if (!fullPath.startsWith(path.resolve(dir))) {
    throw new ApiError(400, 'INVALID_PATH', 'Invalid media path');
  }
  return fullPath;
}

export function streamVideoWithRange(req, res, filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw new ApiError(404, 'VIDEO_NOT_FOUND', 'Video file not found');
  }

  const fileSize = stat.size;
  const range = req.headers.range;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Cache-Control', 'public, max-age=86400');

  if (!range) {
    res.status(200);
    res.setHeader('Content-Length', String(fileSize));
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  const match = range.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) {
    res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
    return;
  }

  const start = match[1] ? Number.parseInt(match[1], 10) : 0;
  const end = match[2] ? Math.min(Number.parseInt(match[2], 10), fileSize - 1) : fileSize - 1;

  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
    res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
    return;
  }

  const chunkSize = end - start + 1;
  res.status(206);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
  res.setHeader('Content-Length', String(chunkSize));
  fs.createReadStream(filePath, { start, end }).pipe(res);
}

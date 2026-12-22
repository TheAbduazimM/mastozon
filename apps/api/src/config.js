import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../../..');

// Load root .env first, then apps/api/.env if present
dotenv.config({ path: path.join(rootDir, '.env') });
dotenv.config({ path: path.resolve(__dirname, '../.env') });

function toInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) ? n : fallback;
}

function toBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

const defaultOrigins = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'https://mastozon.by',
  'https://www.mastozon.by',
  'https://web.mastozon.by',
  'https://admin.mastozon.by',
  'https://mastazon.ru',
  'https://web.mastazon.ru',
  'https://admin.mastazon.ru',
];

const rawCorsOrigins = (process.env.CORS_ORIGINS || defaultOrigins.join(','))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const webPublicUrl = (process.env.WEB_PUBLIC_URL || 'http://localhost:3000').replace(/\/+$/, '');
const adminPublicUrl = (process.env.ADMIN_PUBLIC_URL || 'http://localhost:3001').replace(/\/+$/, '');

// Always allow WEB_PUBLIC_URL, ADMIN_PUBLIC_URL, and their root/web/admin subdomains
const corsOriginSet = new Set(rawCorsOrigins);
for (const u of [webPublicUrl, adminPublicUrl]) {
  try {
    const parsed = new URL(u);
    corsOriginSet.add(parsed.origin);
    const bare = parsed.hostname.replace(/^(www|web|admin)\./, '');
    if (bare.includes('.')) {
      corsOriginSet.add(`${parsed.protocol}//${bare}`);
      corsOriginSet.add(`${parsed.protocol}//www.${bare}`);
      corsOriginSet.add(`${parsed.protocol}//web.${bare}`);
      corsOriginSet.add(`${parsed.protocol}//admin.${bare}`);
      corsOriginSet.add(`${parsed.protocol}//links.${bare}`);
      corsOriginSet.add(`${parsed.protocol}//l.${bare}`);
    }
  } catch {
    // ignore invalid URL
  }
}
const corsOrigins = [...corsOriginSet];

const mediaDir = path.resolve(
  rootDir,
  process.env.MEDIA_DIR || './storage/media'
);

export const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',
  brandName: process.env.BRAND_NAME || 'MASTOZON',
  port: toInt(process.env.API_PORT || process.env.PORT, 4000),
  // Production behind Nginx binds to loopback; Docker/dev use 0.0.0.0
  bindHost: (process.env.BIND_HOST || '0.0.0.0').trim(),
  apiPublicUrl: (process.env.API_PUBLIC_URL || 'http://localhost:4000').replace(/\/+$/, ''),
  webPublicUrl,
  adminPublicUrl,
  corsOrigins,

  databaseUrl:
    process.env.DATABASE_URL ||
    'postgres://mastazon:mastazon_secret@localhost:5432/mastazon',
  pgPoolMax: toInt(process.env.PG_POOL_MAX, 20),
  pgIdleTimeoutMs: toInt(process.env.PG_IDLE_TIMEOUT_MS, 30000),
  pgConnectionTimeoutMs: toInt(process.env.PG_CONNECTION_TIMEOUT_MS, 5000),

  jwtAccessSecret:
    process.env.JWT_ACCESS_SECRET ||
    'dev-only-mastazon-access-secret-please-change-in-production-32chars',
  jwtPreviewSecret:
    process.env.JWT_PREVIEW_SECRET ||
    'dev-only-mastazon-preview-secret-please-change-in-production-32chars',
  jwtIssuer: process.env.JWT_ISSUER || 'mastazon-api',
  jwtAudience: process.env.JWT_AUDIENCE || 'mastazon-access',
  accessTokenTtlSeconds: toInt(process.env.ACCESS_TOKEN_TTL_SECONDS, 900),
  refreshTokenTtlDays: toInt(process.env.REFRESH_TOKEN_TTL_DAYS, 30),

  refreshCookieName: 'mastazon_refresh',
  csrfCookieName: 'mastazon_csrf',
  analyticsVisitorCookieName: 'mz_vid',
  cookieDomain: process.env.COOKIE_DOMAIN || undefined,
  cookieSecure: toBool(process.env.COOKIE_SECURE, process.env.NODE_ENV === 'production'),
  cookieSameSite: process.env.COOKIE_SAME_SITE || 'lax',

  // Mastozon Analytics settings
  analyticsSessionTimeoutMinutes: Math.max(5, toInt(process.env.ANALYTICS_SESSION_TIMEOUT_MINUTES, 30)),
  analyticsRawRetentionDays: Math.max(7, toInt(process.env.ANALYTICS_RAW_RETENTION_DAYS, 180)),
  analyticsReportCacheMs: Math.max(0, toInt(process.env.ANALYTICS_REPORT_CACHE_MS, 30000)),

  googleClientId: (process.env.GOOGLE_CLIENT_ID || '').trim(),
  yandexClientId: (process.env.YANDEX_CLIENT_ID || '').trim(),
  yandexClientSecret: (process.env.YANDEX_CLIENT_SECRET || '').trim(),
  yandexRedirectUri: (
    process.env.YANDEX_REDIRECT_URI ||
    `${(process.env.API_PUBLIC_URL || 'http://localhost:4000').replace(/\/+$/, '')}/api/v1/auth/yandex/callback`
  ).trim(),
  telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  telegramBotUsername: (process.env.TELEGRAM_BOT_USERNAME || 'mastozonbot').replace(/^@/, '').trim(),
  telegramClientId: (process.env.TELEGRAM_CLIENT_ID || '').trim(),
  telegramClientSecret: (process.env.TELEGRAM_CLIENT_SECRET || '').trim(),
  telegramRedirectUri: (
    process.env.TELEGRAM_REDIRECT_URI ||
    `${(process.env.API_PUBLIC_URL || 'http://localhost:4000').replace(/\/+$/, '')}/api/v1/auth/telegram/callback`
  ).trim(),
  enableDevLogin: toBool(process.env.ENABLE_DEV_LOGIN, process.env.NODE_ENV !== 'production'),

  mediaDir,
  maxImageBytes: toInt(process.env.MAX_IMAGE_BYTES, 10 * 1024 * 1024),
  maxVideoBytes: toInt(process.env.MAX_VIDEO_BYTES, 2 * 1024 * 1024 * 1024),

  // HLS / FFmpeg transcoding worker
  ffmpegBin: (process.env.FFMPEG_BIN || 'ffmpeg').trim(),
  ffprobeBin: (process.env.FFPROBE_BIN || 'ffprobe').trim(),
  hlsEnabled: toBool(process.env.HLS_TRANSCODE_ENABLED, true),
  hlsConcurrency: Math.max(1, toInt(process.env.HLS_TRANSCODE_CONCURRENCY, 1)),
  hlsPollIntervalMs: toInt(process.env.HLS_POLL_INTERVAL_MS, 3000),
  hlsSegmentSeconds: toInt(process.env.HLS_SEGMENT_SECONDS, 6),
  hlsFfmpegPreset: (process.env.HLS_FFMPEG_PRESET || 'medium').trim(),
  hlsFfmpegThreads: toInt(process.env.HLS_FFMPEG_THREADS, 0),
  hlsDeleteSourceAfter: toBool(process.env.HLS_DELETE_SOURCE_AFTER, true),

  geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
  geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',

  schedulerEnabled: toBool(process.env.SCHEDULER_ENABLED, true),
  schedulerIntervalMs: toInt(process.env.SCHEDULER_INTERVAL_MS, 30000),
};

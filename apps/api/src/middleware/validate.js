import { z } from 'zod';
import { ApiError } from './errorHandler.js';

export const UUID_RE =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
export const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const USERNAME_RE = /^[A-Za-z0-9_]{3,30}$/;
export const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
export const COUNTRY_RE = /^[A-Z]{2}$/;
export const PROVIDER_RE = /^[a-z0-9_]{1,30}$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const ENUMS = {
  format: ['tv', 'movie', 'ova', 'ona', 'special'],
  release_status: ['announced', 'airing', 'finished', 'hiatus', 'cancelled'],
  dub_status: ['planned', 'in_progress', 'finished', 'paused', 'cancelled'],
  publication_status: ['draft', 'published', 'archived'],
  broadcast_season: ['winter', 'spring', 'summer', 'autumn'],
  age_rating: [0, 6, 12, 16, 18],
  anime_sort: ['newest', 'title', 'year', 'rating', 'updated'],
  user_anime_status: ['planned', 'watching', 'completed', 'paused', 'dropped', 'rewatching'],
  theme: ['dark', 'light', 'system'],
  list_visibility: ['private', 'public'],
  role: ['user', 'moderator', 'admin'],
  relation_type: ['prequel', 'sequel', 'side_story', 'spin_off', 'alternative', 'other'],
  protocol: ['mp4', 'hls', 'dash', 'embed'],
  subtitle_format: ['vtt', 'srt', 'ass'],
  marker_kind: ['intro', 'outro', 'recap'],
  moderation_status: ['visible', 'pending', 'hidden'],
  report_status: ['open', 'in_review', 'resolved', 'rejected'],
};

export const uuidSchema = z.string().regex(UUID_RE, 'Must be a valid UUID');

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function assertUuid(value, field = 'id') {
  if (!isUuid(value)) {
    throw new ApiError(400, 'INVALID_UUID', `Invalid UUID for ${field}`);
  }
  return value;
}

export function parsePagination(query, { defaultLimit = 24, maxLimit = 100 } = {}) {
  const rawPage = Number.parseInt(String(query.page ?? '1'), 10);
  const rawLimit = Number.parseInt(String(query.limit ?? String(defaultLimit)), 10);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
  const limit =
    Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(rawLimit, maxLimit)
      : defaultLimit;
  const offset = (page - 1) * limit;
  return { page, limit, offset };
}

export function parseBoolParam(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const v = String(value).toLowerCase();
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  throw new ApiError(400, 'VALIDATION_ERROR', `Expected boolean value, got "${value}"`);
}

export function parseBody(schema, body) {
  return schema.parse(body ?? {});
}

export const nullableUrlSchema = z
  .string()
  .trim()
  .max(4000)
  .refine((v) => v === '' || /^https?:\/\/.+|^\/media\/.+/.test(v), 'Must be a valid http(s) or /media/ URL')
  .transform((v) => (v === '' ? null : v))
  .nullable()
  .optional();

export const nullableDateSchema = z
  .string()
  .trim()
  .refine((v) => v === '' || DATE_RE.test(v), 'Must be YYYY-MM-DD')
  .transform((v) => (v === '' ? null : v))
  .nullable()
  .optional();

import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { optionalAuth, requireAuth } from '../middleware/auth.js';
import { ApiError, asyncHandler, ok, paginated } from '../middleware/errorHandler.js';
import { rateLimit } from '../middleware/rateLimit.js';
import {
  assertUuid,
  ENUMS,
  isUuid,
  parseBody,
  parsePagination,
  uuidSchema,
} from '../middleware/validate.js';

const router = Router();
const writeLimiter = rateLimit({ windowMs: 60_000, max: 30, keyPrefix: 'public-write' });

async function resolvePublishedAnime(key) {
  const byId = isUuid(key);
  const res = await pool.query(
    `SELECT a.*,
            COALESCE(ep.available_episode_count, 0)::int AS available_episode_count,
            COALESCE(ss.regular_season_count, 0)::int AS regular_season_count,
            ss.expected_regular_episode_count::int AS expected_regular_episode_count
     FROM anime a
     LEFT JOIN LATERAL (
       SELECT COUNT(*) AS available_episode_count
       FROM episodes e
       WHERE e.anime_id = a.id AND e.publication_status = 'published'
     ) ep ON true
     LEFT JOIN LATERAL (
       SELECT COUNT(*) FILTER (WHERE s.number > 0) AS regular_season_count,
              SUM(s.expected_episode_count) FILTER (WHERE s.number > 0) AS expected_regular_episode_count
       FROM seasons s
       WHERE s.anime_id = a.id
     ) ss ON true
     WHERE ${byId ? 'a.id = $1' : 'a.slug = $1'}
       AND a.publication_status = 'published'`,
    [key]
  );
  if (res.rowCount === 0) {
    throw new ApiError(404, 'ANIME_NOT_FOUND', 'Anime not found');
  }
  return res.rows[0];
}

function serializePublicAnimeSummary(row) {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    title_original: row.title_original,
    title_english: row.title_english,
    description: row.description,
    poster_url: row.poster_url,
    banner_url: row.banner_url,
    trailer_url: row.trailer_url,
    format: row.format,
    release_status: row.release_status,
    dub_status: row.dub_status,
    release_year: row.release_year,
    broadcast_season: row.broadcast_season,
    country_code: row.country_code,
    age_rating: row.age_rating,
    default_duration_seconds: row.default_duration_seconds,
    expected_season_count: row.expected_season_count,
    expected_regular_episode_count: row.expected_regular_episode_count ?? null,
    regular_season_count: row.regular_season_count ?? 0,
    available_episode_count: row.available_episode_count ?? 0,
    first_aired_on: row.first_aired_on,
    last_aired_on: row.last_aired_on,
    published_at: row.published_at,
    like_count: row.like_count,
    score_count: row.score_count,
    average_score: row.average_score !== null ? Number(row.average_score) : null,
  };
}

// GET /api/v1/anime — Каталог с поиском, фильтрами и пагинацией
router.get(
  '/anime',
  asyncHandler(async (req, res) => {
    const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 24, maxLimit: 100 });
    const where = ["a.publication_status = 'published'"];
    const params = [];

    if (req.query.q && String(req.query.q).trim()) {
      const q = String(req.query.q).trim();
      params.push(q);
      const idx = params.length;
      where.push(
        `(a.search_vector @@ plainto_tsquery('simple', $${idx}) OR a.title ILIKE '%' || $${idx} || '%' OR a.title_original ILIKE '%' || $${idx} || '%' OR a.title_english ILIKE '%' || $${idx} || '%' OR EXISTS (SELECT 1 FROM anime_translations tr WHERE tr.anime_id = a.id AND tr.title ILIKE '%' || $${idx} || '%'))`
      );
    }

    if (req.query.genre && String(req.query.genre).trim()) {
      params.push(String(req.query.genre).trim());
      where.push(
        `EXISTS (SELECT 1 FROM anime_genres ag JOIN genres g ON g.id = ag.genre_id WHERE ag.anime_id = a.id AND (g.slug = $${params.length} OR g.id::text = $${params.length}))`
      );
    }

    if (req.query.tag && String(req.query.tag).trim()) {
      params.push(String(req.query.tag).trim());
      where.push(
        `EXISTS (SELECT 1 FROM anime_tags at JOIN tags t ON t.id = at.tag_id WHERE at.anime_id = a.id AND (t.slug = $${params.length} OR t.id::text = $${params.length}))`
      );
    }

    if (req.query.format && String(req.query.format).trim()) {
      const f = String(req.query.format).trim();
      if (!ENUMS.format.includes(f)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid format filter');
      params.push(f);
      where.push(`a.format = $${params.length}`);
    }

    if (req.query.year && String(req.query.year).trim()) {
      const yr = Number.parseInt(String(req.query.year), 10);
      if (!Number.isFinite(yr)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid year filter');
      params.push(yr);
      where.push(`a.release_year = $${params.length}`);
    }

    if (req.query.release_status && String(req.query.release_status).trim()) {
      const rs = String(req.query.release_status).trim();
      if (!ENUMS.release_status.includes(rs)) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid release_status filter');
      }
      params.push(rs);
      where.push(`a.release_status = $${params.length}`);
    }

    if (req.query.dub_status && String(req.query.dub_status).trim()) {
      const ds = String(req.query.dub_status).trim();
      if (!ENUMS.dub_status.includes(ds)) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid dub_status filter');
      }
      params.push(ds);
      where.push(`a.dub_status = $${params.length}`);
    }

    const sortKey = String(req.query.sort || 'newest').trim();
    if (!ENUMS.anime_sort.includes(sortKey)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid sort parameter');
    }
    const orderMap = {
      newest: 'a.published_at DESC NULLS LAST, a.created_at DESC',
      title: 'lower(a.title) ASC',
      year: 'a.release_year DESC NULLS LAST, a.published_at DESC NULLS LAST',
      rating: 'a.average_score DESC NULLS LAST, a.like_count DESC, a.published_at DESC NULLS LAST',
      updated: 'a.updated_at DESC',
    };

    const whereSql = where.join(' AND ');
    const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM anime a WHERE ${whereSql}`, params);

    const rowsRes = await pool.query(
      `SELECT a.*,
              COALESCE(ep.available_episode_count, 0)::int AS available_episode_count,
              COALESCE(ss.regular_season_count, 0)::int AS regular_season_count,
              ss.expected_regular_episode_count::int AS expected_regular_episode_count
       FROM anime a
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS available_episode_count
         FROM episodes e
         WHERE e.anime_id = a.id AND e.publication_status = 'published'
       ) ep ON true
       LEFT JOIN LATERAL (
         SELECT COUNT(*) FILTER (WHERE s.number > 0) AS regular_season_count,
                SUM(s.expected_episode_count) FILTER (WHERE s.number > 0) AS expected_regular_episode_count
         FROM seasons s
         WHERE s.anime_id = a.id
       ) ss ON true
       WHERE ${whereSql}
       ORDER BY ${orderMap[sortKey]}
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );

    return paginated(res, {
      items: rowsRes.rows.map(serializePublicAnimeSummary),
      page,
      limit,
      total: countRes.rows[0].total,
    });
  })
);

// GET /api/v1/genres
router.get(
  '/genres',
  asyncHandler(async (_req, res) => {
    const result = await pool.query(
      'SELECT id, slug, name_uz, name_ru, name_en FROM genres ORDER BY name_ru NULLS LAST, name_uz ASC'
    );
    return ok(res, result.rows);
  })
);

// GET /api/v1/tags
router.get(
  '/tags',
  asyncHandler(async (_req, res) => {
    const result = await pool.query(
      'SELECT id, slug, name_uz, name_ru, name_en, description, is_spoiler FROM tags ORDER BY name_ru NULLS LAST, name_uz ASC'
    );
    return ok(res, result.rows);
  })
);

// GET /api/v1/studios
router.get(
  '/studios',
  asyncHandler(async (_req, res) => {
    const result = await pool.query('SELECT id, name, website_url FROM studios ORDER BY lower(name) ASC');
    return ok(res, result.rows);
  })
);

// GET /api/v1/anime/:key — Карточка аниме по UUID или slug
router.get(
  '/anime/:key',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const row = await resolvePublishedAnime(req.params.key);
    const [genresRes, tagsRes, studiosRes, transRes, relRes] = await Promise.all([
      pool.query(
        `SELECT g.id, g.slug, g.name_uz, g.name_ru, g.name_en
         FROM anime_genres ag JOIN genres g ON g.id = ag.genre_id
         WHERE ag.anime_id = $1 ORDER BY g.name_ru NULLS LAST, g.name_uz ASC`,
        [row.id]
      ),
      pool.query(
        `SELECT t.id, t.slug, t.name_uz, t.name_ru, t.name_en, t.description, t.is_spoiler
         FROM anime_tags at JOIN tags t ON t.id = at.tag_id
         WHERE at.anime_id = $1 ORDER BY t.name_ru NULLS LAST, t.name_uz ASC`,
        [row.id]
      ),
      pool.query(
        `SELECT s.id, s.name, s.website_url
         FROM anime_studios ast JOIN studios s ON s.id = ast.studio_id
         WHERE ast.anime_id = $1 ORDER BY lower(s.name) ASC`,
        [row.id]
      ),
      pool.query(
        'SELECT language, title, description FROM anime_translations WHERE anime_id = $1 ORDER BY language',
        [row.id]
      ),
      pool.query(
        `SELECT r.relation_type, a.id, a.slug, a.title, a.poster_url, a.format, a.release_year
         FROM anime_relations r
         JOIN anime a ON a.id = r.related_anime_id
         WHERE r.anime_id = $1 AND a.publication_status = 'published'
         ORDER BY a.release_year ASC NULLS LAST`,
        [row.id]
      ),
    ]);

    let myEntry = null;
    if (req.user) {
      const meRes = await pool.query(
        `SELECT status, is_saved, is_liked, score, notes, started_on, completed_on, updated_at
         FROM user_anime_lists WHERE user_id = $1 AND anime_id = $2`,
        [req.user.id, row.id]
      );
      myEntry = meRes.rows[0] || null;
    }

    return ok(res, {
      ...serializePublicAnimeSummary(row),
      dubbing: config.brandName,
      genres: genresRes.rows,
      tags: tagsRes.rows,
      studios: studiosRes.rows,
      translations: transRes.rows,
      relations: relRes.rows,
      ...(req.user ? { user_entry: myEntry } : {}),
    });
  })
);

// GET /api/v1/anime/:key/seasons — Сезоны и количество доступных серий
router.get(
  '/anime/:key/seasons',
  asyncHandler(async (req, res) => {
    const anime = await resolvePublishedAnime(req.params.key);
    const seasonsRes = await pool.query(
      `SELECT s.id, s.anime_id, s.number, s.title, s.description, s.poster_url,
              s.release_year, s.expected_episode_count, s.created_at, s.updated_at,
              COALESCE(ep.cnt, 0)::int AS available_episode_count
       FROM seasons s
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS cnt FROM episodes e
         WHERE e.season_id = s.id AND e.publication_status = 'published'
       ) ep ON true
       WHERE s.anime_id = $1
       ORDER BY s.number ASC`,
      [anime.id]
    );
    return ok(res, seasonsRes.rows);
  })
);

// GET /api/v1/seasons/:id/episodes — Опубликованные серии сезона
router.get(
  '/seasons/:id/episodes',
  asyncHandler(async (req, res) => {
    const seasonId = assertUuid(req.params.id, 'id');
    const seasonCheck = await pool.query(
      `SELECT s.id FROM seasons s
       JOIN anime a ON a.id = s.anime_id
       WHERE s.id = $1 AND a.publication_status = 'published'`,
      [seasonId]
    );
    if (seasonCheck.rowCount === 0) {
      throw new ApiError(404, 'SEASON_NOT_FOUND', 'Season not found');
    }

    const epsRes = await pool.query(
      `SELECT e.id, e.season_id, e.anime_id, e.number, e.display_number, e.title,
              e.description, e.thumbnail_url, e.duration_seconds, e.original_air_date,
              e.published_at,
              EXISTS (SELECT 1 FROM episode_sources es WHERE es.episode_id = e.id) AS available
       FROM episodes e
       WHERE e.season_id = $1 AND e.publication_status = 'published'
       ORDER BY e.number ASC`,
      [seasonId]
    );
    return ok(res, epsRes.rows);
  })
);

// GET /api/v1/episodes/:id — Серия, видео, субтитры и интервалы пропуска
router.get(
  '/episodes/:id',
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    const epRes = await pool.query(
      `SELECT e.id, e.season_id, e.anime_id, e.number, e.display_number, e.title,
              e.description, e.thumbnail_url, e.duration_seconds, e.original_air_date,
              e.published_at,
              s.number AS season_number,
              a.slug AS anime_slug, a.title AS anime_title, a.poster_url
       FROM episodes e
       JOIN seasons s ON s.id = e.season_id
       JOIN anime a ON a.id = e.anime_id
       WHERE e.id = $1 AND e.publication_status = 'published' AND a.publication_status = 'published'`,
      [episodeId]
    );
    if (epRes.rowCount === 0) {
      throw new ApiError(404, 'EPISODE_NOT_FOUND', 'Episode not found');
    }
    const ep = epRes.rows[0];

    const [sourcesRes, subsRes, markersRes, navRes, castRes] = await Promise.all([
      pool.query(
        `SELECT id, protocol, url, source_name, height, is_default
         FROM episode_sources
         WHERE episode_id = $1
         ORDER BY is_default DESC, height DESC, created_at ASC`,
        [episodeId]
      ),
      pool.query(
        `SELECT id, language_code, label, format, url
         FROM episode_subtitles
         WHERE episode_id = $1
         ORDER BY label ASC`,
        [episodeId]
      ),
      pool.query(
        `SELECT id, kind, start_seconds, end_seconds
         FROM episode_markers
         WHERE episode_id = $1
         ORDER BY start_seconds ASC`,
        [episodeId]
      ),
      pool.query(
        `SELECT
           (SELECT e2.id FROM episodes e2 JOIN seasons s2 ON s2.id = e2.season_id
            WHERE e2.anime_id = $1 AND e2.publication_status = 'published'
              AND (s2.number > $2 OR (s2.number = $2 AND e2.number > $3))
            ORDER BY s2.number ASC, e2.number ASC LIMIT 1) AS next_episode_id,
           (SELECT e2.id FROM episodes e2 JOIN seasons s2 ON s2.id = e2.season_id
            WHERE e2.anime_id = $1 AND e2.publication_status = 'published'
              AND (s2.number < $2 OR (s2.number = $2 AND e2.number < $3))
            ORDER BY s2.number DESC, e2.number DESC LIMIT 1) AS previous_episode_id`,
        [ep.anime_id, ep.season_number, ep.number]
      ),
      pool
        .query(
          `SELECT ec.id, ec.character_name, ec.member_id, ec.sort_order,
                  tm.username, tm.display_name, tm.avatar_url, tm.role
           FROM episode_cast ec
           JOIN team_members tm ON tm.id = ec.member_id
           WHERE ec.episode_id = $1
           ORDER BY ec.sort_order ASC, ec.created_at ASC`,
          [episodeId]
        )
        .catch(() => ({ rows: [] })),
    ]);

    return ok(res, {
      id: ep.id,
      anime_id: ep.anime_id,
      anime_slug: ep.anime_slug,
      anime_title: ep.anime_title,
      season_id: ep.season_id,
      season_number: ep.season_number,
      number: ep.number,
      display_number: ep.display_number,
      title: ep.title,
      description: ep.description,
      thumbnail_url: ep.thumbnail_url,
      poster_url: ep.poster_url,
      duration_seconds: ep.duration_seconds,
      original_air_date: ep.original_air_date,
      published_at: ep.published_at,
      dubbing: config.brandName,
      available: sourcesRes.rowCount > 0,
      next_episode_id: navRes.rows[0]?.next_episode_id || null,
      previous_episode_id: navRes.rows[0]?.previous_episode_id || null,
      sources: sourcesRes.rows,
      subtitles: subsRes.rows,
      markers: markersRes.rows,
      cast: castRes.rows,
    });
  })
);

// =============================================================================
// COMMENTS & REPORTS (PUBLIC)
// =============================================================================
const createCommentSchema = z.object({
  body: z.string().trim().min(1).max(5000),
  is_spoiler: z.boolean().optional().default(false),
});

// GET /api/v1/anime/:id/comments
router.get(
  '/anime/:id/comments',
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    const { page, limit, offset } = parsePagination(req.query);

    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total FROM comments
       WHERE anime_id = $1 AND episode_id IS NULL AND deleted_at IS NULL AND moderation_status = 'visible'`,
      [animeId]
    );
    const itemsRes = await pool.query(
      `SELECT c.id, c.anime_id, c.episode_id, c.body, c.is_spoiler, c.created_at, c.updated_at,
              u.id AS user_id, u.username, u.display_name, u.avatar_url, u.role
       FROM comments c
       JOIN users u ON u.id = c.user_id
       WHERE c.anime_id = $1 AND c.episode_id IS NULL AND c.deleted_at IS NULL AND c.moderation_status = 'visible'
       ORDER BY c.created_at DESC
       LIMIT $2 OFFSET $3`,
      [animeId, limit, offset]
    );
    return paginated(res, { items: itemsRes.rows, page, limit, total: countRes.rows[0].total });
  })
);

// POST /api/v1/anime/:id/comments
router.post(
  '/anime/:id/comments',
  requireAuth,
  writeLimiter,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    const body = parseBody(createCommentSchema, req.body);

    const check = await pool.query(
      "SELECT id FROM anime WHERE id = $1 AND publication_status = 'published'",
      [animeId]
    );
    if (check.rowCount === 0) throw new ApiError(404, 'ANIME_NOT_FOUND', 'Anime not found');

    const ins = await pool.query(
      `INSERT INTO comments (user_id, anime_id, episode_id, body, is_spoiler)
       VALUES ($1, $2, NULL, $3, $4)
       RETURNING id, anime_id, episode_id, body, is_spoiler, moderation_status, created_at, updated_at`,
      [req.user.id, animeId, body.body, body.is_spoiler]
    );

    return ok(
      res,
      {
        ...ins.rows[0],
        user_id: req.user.id,
        username: req.user.username,
        display_name: req.user.display_name,
        avatar_url: req.user.avatar_url,
        role: req.user.role,
      },
      201
    );
  })
);

// GET /api/v1/episodes/:id/comments
router.get(
  '/episodes/:id/comments',
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    const { page, limit, offset } = parsePagination(req.query);

    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total FROM comments
       WHERE episode_id = $1 AND deleted_at IS NULL AND moderation_status = 'visible'`,
      [episodeId]
    );
    const itemsRes = await pool.query(
      `SELECT c.id, c.anime_id, c.episode_id, c.body, c.is_spoiler, c.created_at, c.updated_at,
              u.id AS user_id, u.username, u.display_name, u.avatar_url, u.role
       FROM comments c
       JOIN users u ON u.id = c.user_id
       WHERE c.episode_id = $1 AND c.deleted_at IS NULL AND c.moderation_status = 'visible'
       ORDER BY c.created_at DESC
       LIMIT $2 OFFSET $3`,
      [episodeId, limit, offset]
    );
    return paginated(res, { items: itemsRes.rows, page, limit, total: countRes.rows[0].total });
  })
);

// POST /api/v1/episodes/:id/comments
router.post(
  '/episodes/:id/comments',
  requireAuth,
  writeLimiter,
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    const body = parseBody(createCommentSchema, req.body);

    const epRes = await pool.query(
      "SELECT id, anime_id FROM episodes WHERE id = $1 AND publication_status = 'published'",
      [episodeId]
    );
    if (epRes.rowCount === 0) throw new ApiError(404, 'EPISODE_NOT_FOUND', 'Episode not found');

    const ins = await pool.query(
      `INSERT INTO comments (user_id, anime_id, episode_id, body, is_spoiler)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, anime_id, episode_id, body, is_spoiler, moderation_status, created_at, updated_at`,
      [req.user.id, epRes.rows[0].anime_id, episodeId, body.body, body.is_spoiler]
    );

    return ok(
      res,
      {
        ...ins.rows[0],
        user_id: req.user.id,
        username: req.user.username,
        display_name: req.user.display_name,
        avatar_url: req.user.avatar_url,
        role: req.user.role,
      },
      201
    );
  })
);

// DELETE /api/v1/comments/:id — Удалить свой комментарий
router.delete(
  '/comments/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const commentId = assertUuid(req.params.id, 'id');
    const existing = await pool.query(
      'SELECT id, user_id FROM comments WHERE id = $1 AND deleted_at IS NULL',
      [commentId]
    );
    if (existing.rowCount === 0) {
      throw new ApiError(404, 'COMMENT_NOT_FOUND', 'Comment not found');
    }
    const isStaff = req.user.role === 'admin' || req.user.role === 'moderator';
    if (existing.rows[0].user_id !== req.user.id && !isStaff) {
      throw new ApiError(403, 'FORBIDDEN', 'You can only delete your own comments');
    }

    await pool.query(
      `UPDATE comments SET deleted_at = now(), deleted_by = $2, delete_reason = 'user_deleted'
       WHERE id = $1`,
      [commentId, req.user.id]
    );
    return ok(res, { deleted: true, id: commentId });
  })
);

// POST /api/v1/reports — Сообщить о проблеме с тайтлом, серией или комментарием
const reportSchema = z
  .object({
    anime_id: uuidSchema.optional(),
    episode_id: uuidSchema.optional(),
    comment_id: uuidSchema.optional(),
    reason: z.string().trim().min(2).max(100),
    description: z.string().trim().max(5000).optional().default(''),
  })
  .refine((d) => Boolean(d.anime_id || d.episode_id || d.comment_id), {
    message: 'At least one of anime_id, episode_id, or comment_id is required',
  });

router.post(
  '/reports',
  requireAuth,
  writeLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(reportSchema, req.body);
    const ins = await pool.query(
      `INSERT INTO reports (user_id, anime_id, episode_id, comment_id, reason, description)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, anime_id, episode_id, comment_id, reason, description, status, created_at`,
      [
        req.user.id,
        body.anime_id || null,
        body.episode_id || null,
        body.comment_id || null,
        body.reason,
        body.description,
      ]
    );
    return ok(res, ins.rows[0], 201);
  })
);

export default router;

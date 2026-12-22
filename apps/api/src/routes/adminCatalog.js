import path from 'node:path';
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { pool, withTransaction } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { ApiError, asyncHandler, ok, paginated } from '../middleware/errorHandler.js';
import {
  assertUuid,
  COUNTRY_RE,
  ENUMS,
  LANG_RE,
  nullableDateSchema,
  nullableUrlSchema,
  parseBody,
  parsePagination,
  PROVIDER_RE,
  SLUG_RE,
  uuidSchema,
} from '../middleware/validate.js';
import { aiAutofillAnime } from '../services/aiAutofillService.js';
import { recordAudit } from '../services/auditService.js';
import { enqueueHlsTranscodeJob, worker as hlsWorker } from '../services/hlsTranscoderService.js';
import {
  detectMp4File,
  hlsSourceUpload,
  imageUpload,
  removeMediaFileIfExists,
  saveValidatedImage,
  videoUpload,
} from '../services/mediaService.js';
import { signPreviewToken } from '../services/tokenService.js';

const router = Router();
const requireStaff = [requireAuth, requireRole('admin', 'moderator')];
const requireAdmin = [requireAuth, requireRole('admin')];

async function fetchAdminAnimeDetail(animeId) {
  const res = await pool.query(
    `SELECT a.*, a.id AS anime_id,
            COALESCE(ep.added_episode_count, 0)::int AS added_episode_count,
            COALESCE(ep.published_episode_count, 0)::int AS published_episode_count,
            COALESCE(ep.published_episode_count, 0)::int AS available_episode_count,
            COALESCE(ss.added_season_count, 0)::int AS added_season_count,
            COALESCE(ss.regular_season_count, 0)::int AS regular_season_count,
            ss.expected_regular_episode_count::int AS expected_regular_episode_count
     FROM anime a
     LEFT JOIN LATERAL (
       SELECT COUNT(*) AS added_episode_count,
              COUNT(*) FILTER (WHERE e.publication_status = 'published') AS published_episode_count
       FROM episodes e WHERE e.anime_id = a.id
     ) ep ON true
     LEFT JOIN LATERAL (
       SELECT COUNT(*) AS added_season_count,
              COUNT(*) FILTER (WHERE s.number > 0) AS regular_season_count,
              SUM(s.expected_episode_count) FILTER (WHERE s.number > 0) AS expected_regular_episode_count
       FROM seasons s WHERE s.anime_id = a.id
     ) ss ON true
     WHERE a.id = $1`,
    [animeId]
  );
  if (res.rowCount === 0) throw new ApiError(404, 'ANIME_NOT_FOUND', 'Anime not found');
  const row = res.rows[0];

  const [genres, tags, studios, translations, externalIds, relations] = await Promise.all([
    pool.query('SELECT genre_id FROM anime_genres WHERE anime_id = $1', [animeId]),
    pool.query('SELECT tag_id FROM anime_tags WHERE anime_id = $1', [animeId]),
    pool.query('SELECT studio_id FROM anime_studios WHERE anime_id = $1', [animeId]),
    pool.query('SELECT language, title, description, updated_at FROM anime_translations WHERE anime_id = $1 ORDER BY language', [animeId]),
    pool.query('SELECT provider, external_id, updated_at FROM anime_external_ids WHERE anime_id = $1 ORDER BY provider', [animeId]),
    pool.query(
      `SELECT r.related_anime_id, r.relation_type, r.created_at,
              a2.slug AS related_slug, a2.title AS related_title, a2.poster_url AS related_poster_url
       FROM anime_relations r
       JOIN anime a2 ON a2.id = r.related_anime_id
       WHERE r.anime_id = $1
       ORDER BY r.created_at DESC`,
      [animeId]
    ),
  ]);

  return {
    ...row,
    average_score: row.average_score !== null ? Number(row.average_score) : null,
    genre_ids: genres.rows.map((r) => r.genre_id),
    tag_ids: tags.rows.map((r) => r.tag_id),
    studio_ids: studios.rows.map((r) => r.studio_id),
    translations: translations.rows,
    external_ids: externalIds.rows,
    relations: relations.rows,
  };
}

// =============================================================================
// ANIME CRUD
// =============================================================================
// GET /api/v1/admin/anime
router.get(
  '/anime',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 20, maxLimit: 100 });
    const where = ['1=1'];
    const params = [];

    if (req.query.publication_status) {
      const ps = String(req.query.publication_status);
      if (!ENUMS.publication_status.includes(ps)) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid publication_status filter');
      }
      params.push(ps);
      where.push(`a.publication_status = $${params.length}`);
    }
    if (req.query.q && String(req.query.q).trim()) {
      params.push(String(req.query.q).trim());
      const i = params.length;
      where.push(
        `(a.search_vector @@ plainto_tsquery('simple', $${i}) OR a.title ILIKE '%' || $${i} || '%' OR a.slug ILIKE '%' || $${i} || '%' OR a.title_original ILIKE '%' || $${i} || '%')`
      );
    }

    const whereSql = where.join(' AND ');
    const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM anime a WHERE ${whereSql}`, params);
    const itemsRes = await pool.query(
      `SELECT a.*, a.id AS anime_id,
              COALESCE(ep.added_episode_count, 0)::int AS added_episode_count,
              COALESCE(ep.published_episode_count, 0)::int AS published_episode_count,
              COALESCE(ep.published_episode_count, 0)::int AS available_episode_count,
              COALESCE(ss.added_season_count, 0)::int AS added_season_count,
              COALESCE(ss.regular_season_count, 0)::int AS regular_season_count,
              ss.expected_regular_episode_count::int AS expected_regular_episode_count
       FROM anime a
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS added_episode_count,
                COUNT(*) FILTER (WHERE e.publication_status = 'published') AS published_episode_count
         FROM episodes e WHERE e.anime_id = a.id
       ) ep ON true
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS added_season_count,
                COUNT(*) FILTER (WHERE s.number > 0) AS regular_season_count,
                SUM(s.expected_episode_count) FILTER (WHERE s.number > 0) AS expected_regular_episode_count
         FROM seasons s WHERE s.anime_id = a.id
       ) ss ON true
       WHERE ${whereSql}
       ORDER BY a.updated_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );

    return paginated(res, {
      items: itemsRes.rows.map((r) => ({
        ...r,
        average_score: r.average_score !== null ? Number(r.average_score) : null,
      })),
      page,
      limit,
      total: countRes.rows[0].total,
    });
  })
);

const animeBaseFields = {
  slug: z.string().trim().min(1).max(200).regex(SLUG_RE, 'Slug must be lowercase kebab-case'),
  title: z.string().trim().min(1).max(300),
  title_original: z.string().trim().max(300).nullable().optional(),
  title_english: z.string().trim().max(300).nullable().optional(),
  description: z.string().max(100000).optional(),
  poster_url: nullableUrlSchema,
  banner_url: nullableUrlSchema,
  trailer_url: nullableUrlSchema,
  format: z.enum(ENUMS.format).optional(),
  release_status: z.enum(ENUMS.release_status).optional(),
  dub_status: z.enum(ENUMS.dub_status).optional(),
  publication_status: z.enum(ENUMS.publication_status).optional(),
  release_year: z.number().int().min(1900).max(2100).nullable().optional(),
  broadcast_season: z.enum(ENUMS.broadcast_season).nullable().optional(),
  country_code: z.string().regex(COUNTRY_RE).optional(),
  age_rating: z
    .number()
    .int()
    .refine((v) => ENUMS.age_rating.includes(v), 'age_rating must be 0, 6, 12, 16, or 18')
    .nullable()
    .optional(),
  default_duration_seconds: z.number().int().min(1).max(86400).nullable().optional(),
  expected_season_count: z.number().int().min(0).max(200).nullable().optional(),
  first_aired_on: nullableDateSchema,
  last_aired_on: nullableDateSchema,
};

const createAnimeSchema = z.object(animeBaseFields);
const patchAnimeSchema = z.object({
  ...animeBaseFields,
  slug: animeBaseFields.slug.optional(),
  title: animeBaseFields.title.optional(),
});

// POST /api/v1/admin/anime
router.post(
  '/anime',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(createAnimeSchema, req.body);
    const pubStatus = body.publication_status || 'draft';

    const createdId = await withTransaction(async (client) => {
      const ins = await client.query(
        `INSERT INTO anime (
           slug, title, title_original, title_english, description,
           poster_url, banner_url, trailer_url, format, release_status,
           dub_status, publication_status, release_year, broadcast_season,
           country_code, age_rating, default_duration_seconds, expected_season_count,
           first_aired_on, last_aired_on, published_at, created_by
         )
         VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, $10,
           $11, $12, $13, $14,
           $15, $16, $17, $18,
           $19, $20, $21, $22
         )
         RETURNING id`,
        [
          body.slug,
          body.title,
          body.title_original ?? null,
          body.title_english ?? null,
          body.description ?? '',
          body.poster_url ?? null,
          body.banner_url ?? null,
          body.trailer_url ?? null,
          body.format ?? 'tv',
          body.release_status ?? 'airing',
          body.dub_status ?? 'planned',
          pubStatus,
          body.release_year ?? null,
          body.broadcast_season ?? null,
          body.country_code ?? 'JP',
          body.age_rating ?? null,
          body.default_duration_seconds ?? null,
          body.expected_season_count ?? null,
          body.first_aired_on ?? null,
          body.last_aired_on ?? null,
          pubStatus === 'published' ? new Date() : null,
          req.user.id,
        ]
      );
      const id = ins.rows[0].id;
      await recordAudit(client, {
        actorUserId: req.user.id,
        action: 'anime.create',
        entityType: 'anime',
        entityId: id,
        details: { slug: body.slug, title: body.title },
      });
      return id;
    });

    const detail = await fetchAdminAnimeDetail(createdId);
    return ok(res, detail, 201);
  })
);

// GET /api/v1/admin/anime/:id
router.get(
  '/anime/:id',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    return ok(res, await fetchAdminAnimeDetail(animeId));
  })
);

// PATCH /api/v1/admin/anime/:id
router.patch(
  '/anime/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    const body = parseBody(patchAnimeSchema, req.body);

    await withTransaction(async (client) => {
      const existing = await client.query('SELECT id, publication_status, published_at FROM anime WHERE id = $1', [animeId]);
      if (existing.rowCount === 0) throw new ApiError(404, 'ANIME_NOT_FOUND', 'Anime not found');

      const sets = [];
      const vals = [];
      for (const [k, v] of Object.entries(body)) {
        if (v !== undefined) {
          vals.push(v);
          sets.push(`${k} = $${vals.length}`);
        }
      }
      if (body.publication_status === 'published' && !existing.rows[0].published_at) {
        sets.push('published_at = now()');
      }

      if (sets.length > 0) {
        vals.push(animeId);
        await client.query(`UPDATE anime SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
        await recordAudit(client, {
          actorUserId: req.user.id,
          action: 'anime.update',
          entityType: 'anime',
          entityId: animeId,
          details: { fields: Object.keys(body) },
        });
      }
    });

    return ok(res, await fetchAdminAnimeDetail(animeId));
  })
);

// DELETE /api/v1/admin/anime/:id — Архивировать тайтл с сохранением истории
router.delete(
  '/anime/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    await withTransaction(async (client) => {
      const upd = await client.query(
        `UPDATE anime SET publication_status = 'archived' WHERE id = $1 RETURNING id, slug`,
        [animeId]
      );
      if (upd.rowCount === 0) throw new ApiError(404, 'ANIME_NOT_FOUND', 'Anime not found');
      await recordAudit(client, {
        actorUserId: req.user.id,
        action: 'anime.archive',
        entityType: 'anime',
        entityId: animeId,
        details: { slug: upd.rows[0].slug },
      });
    });
    return ok(res, { id: animeId, publication_status: 'archived' });
  })
);

const permanentDeleteSchema = z.object({
  confirm: z.string().trim().min(1).max(200),
});

// DELETE /api/v1/admin/anime/:id/permanent
router.delete(
  '/anime/:id/permanent',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    const body = parseBody(permanentDeleteSchema, req.body);

    const filesToDelete = await withTransaction(async (client) => {
      const cur = await client.query('SELECT id, slug, title FROM anime WHERE id = $1', [animeId]);
      if (cur.rowCount === 0) throw new ApiError(404, 'ANIME_NOT_FOUND', 'Anime not found');
      const row = cur.rows[0];
      if (body.confirm !== row.slug && body.confirm !== row.title && body.confirm !== 'DELETE') {
        throw new ApiError(400, 'CONFIRM_MISMATCH', `Confirmation must match slug "${row.slug}"`);
      }

      const sources = await client.query(
        `SELECT es.storage_path FROM episode_sources es
         JOIN episodes e ON e.id = es.episode_id
         WHERE e.anime_id = $1 AND es.storage_path IS NOT NULL`,
        [animeId]
      );
      await client.query('DELETE FROM anime WHERE id = $1', [animeId]);
      await recordAudit(client, {
        actorUserId: req.user.id,
        action: 'anime.delete_permanent',
        entityType: 'anime',
        entityId: animeId,
        details: { slug: row.slug, title: row.title },
      });
      return sources.rows.map((r) => r.storage_path);
    });

    await Promise.all(filesToDelete.map(removeMediaFileIfExists));
    return ok(res, { deleted: true, id: animeId });
  })
);

// PUT /api/v1/admin/anime/:id/taxonomy
const taxonomySchema = z.object({
  genre_ids: z.array(uuidSchema).optional(),
  tag_ids: z.array(uuidSchema).optional(),
  studio_ids: z.array(uuidSchema).optional(),
});

router.put(
  '/anime/:id/taxonomy',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    const body = parseBody(taxonomySchema, req.body);

    await withTransaction(async (client) => {
      const exists = await client.query('SELECT id FROM anime WHERE id = $1', [animeId]);
      if (exists.rowCount === 0) throw new ApiError(404, 'ANIME_NOT_FOUND', 'Anime not found');

      if (body.genre_ids !== undefined) {
        await client.query('DELETE FROM anime_genres WHERE anime_id = $1', [animeId]);
        for (const gid of new Set(body.genre_ids)) {
          await client.query('INSERT INTO anime_genres (anime_id, genre_id) VALUES ($1, $2)', [animeId, gid]);
        }
      }
      if (body.tag_ids !== undefined) {
        await client.query('DELETE FROM anime_tags WHERE anime_id = $1', [animeId]);
        for (const tid of new Set(body.tag_ids)) {
          await client.query('INSERT INTO anime_tags (anime_id, tag_id) VALUES ($1, $2)', [animeId, tid]);
        }
      }
      if (body.studio_ids !== undefined) {
        await client.query('DELETE FROM anime_studios WHERE anime_id = $1', [animeId]);
        for (const sid of new Set(body.studio_ids)) {
          await client.query('INSERT INTO anime_studios (anime_id, studio_id) VALUES ($1, $2)', [animeId, sid]);
        }
      }
      await recordAudit(client, {
        actorUserId: req.user.id,
        action: 'anime.taxonomy_update',
        entityType: 'anime',
        entityId: animeId,
        details: body,
      });
    });

    return ok(res, await fetchAdminAnimeDetail(animeId));
  })
);

// PUT /api/v1/admin/anime/:id/translations/:language
const translationSchema = z.object({
  title: z.string().trim().min(1).max(300),
  description: z.string().max(100000).optional().default(''),
});

router.put(
  '/anime/:id/translations/:language',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    const language = String(req.params.language).trim();
    if (!LANG_RE.test(language)) throw new ApiError(400, 'INVALID_LANGUAGE', 'Invalid language code');
    const body = parseBody(translationSchema, req.body);

    const saved = await pool.query(
      `INSERT INTO anime_translations (anime_id, language, title, description)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (anime_id, language) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description
       RETURNING anime_id, language, title, description, updated_at`,
      [animeId, language, body.title, body.description]
    );
    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'anime.translation_upsert',
      entityType: 'anime',
      entityId: animeId,
      details: { language },
    });
    return ok(res, saved.rows[0]);
  })
);

// DELETE /api/v1/admin/anime/:id/translations/:language
router.delete(
  '/anime/:id/translations/:language',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    const language = String(req.params.language).trim();
    const del = await pool.query(
      'DELETE FROM anime_translations WHERE anime_id = $1 AND language = $2 RETURNING language',
      [animeId, language]
    );
    if (del.rowCount === 0) throw new ApiError(404, 'TRANSLATION_NOT_FOUND', 'Translation not found');
    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'anime.translation_delete',
      entityType: 'anime',
      entityId: animeId,
      details: { language },
    });
    return ok(res, { deleted: true, language });
  })
);

// PUT /api/v1/admin/anime/:id/external-ids
const externalIdSchema = z.object({
  provider: z.string().regex(PROVIDER_RE, 'Provider must match ^[a-z0-9_]{1,30}$'),
  external_id: z.string().trim().min(1).max(100),
});

router.put(
  '/anime/:id/external-ids',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    const body = parseBody(externalIdSchema, req.body);
    const saved = await pool.query(
      `INSERT INTO anime_external_ids (anime_id, provider, external_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (anime_id, provider) DO UPDATE SET external_id = EXCLUDED.external_id
       RETURNING anime_id, provider, external_id, updated_at`,
      [animeId, body.provider, body.external_id]
    );
    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'anime.external_id_upsert',
      entityType: 'anime',
      entityId: animeId,
      details: body,
    });
    return ok(res, saved.rows[0]);
  })
);

// DELETE /api/v1/admin/anime/:id/external-ids/:provider
router.delete(
  '/anime/:id/external-ids/:provider',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    const provider = String(req.params.provider).trim();
    const del = await pool.query(
      'DELETE FROM anime_external_ids WHERE anime_id = $1 AND provider = $2 RETURNING provider',
      [animeId, provider]
    );
    if (del.rowCount === 0) throw new ApiError(404, 'EXTERNAL_ID_NOT_FOUND', 'External ID not found');
    return ok(res, { deleted: true, provider });
  })
);

// POST & DELETE /api/v1/admin/anime/:id/relations
const relationSchema = z.object({
  related_anime_id: uuidSchema,
  relation_type: z.enum(ENUMS.relation_type),
});

router.post(
  '/anime/:id/relations',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    const body = parseBody(relationSchema, req.body);
    if (animeId === body.related_anime_id) {
      throw new ApiError(400, 'SELF_RELATION', 'Cannot relate an anime to itself');
    }
    const ins = await pool.query(
      `INSERT INTO anime_relations (anime_id, related_anime_id, relation_type)
       VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING
       RETURNING anime_id, related_anime_id, relation_type, created_at`,
      [animeId, body.related_anime_id, body.relation_type]
    );
    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'anime.relation_add',
      entityType: 'anime',
      entityId: animeId,
      details: body,
    });
    return ok(res, ins.rows[0] || { anime_id: animeId, ...body }, 201);
  })
);

router.delete(
  '/anime/:id/relations',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    const body = parseBody(relationSchema, req.body);
    const del = await pool.query(
      `DELETE FROM anime_relations
       WHERE anime_id = $1 AND related_anime_id = $2 AND relation_type = $3`,
      [animeId, body.related_anime_id, body.relation_type]
    );
    if (del.rowCount === 0) throw new ApiError(404, 'RELATION_NOT_FOUND', 'Relation not found');
    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'anime.relation_delete',
      entityType: 'anime',
      entityId: animeId,
      details: body,
    });
    return ok(res, { deleted: true });
  })
);

// =============================================================================
// SEASONS CRUD
// =============================================================================
// GET /api/v1/admin/anime/:id/seasons
router.get(
  '/anime/:id/seasons',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    const seasonsRes = await pool.query(
      `SELECT s.*,
              COALESCE(ep.total_episodes, 0)::int AS added_episode_count,
              COALESCE(ep.published_episodes, 0)::int AS available_episode_count
       FROM seasons s
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS total_episodes,
                COUNT(*) FILTER (WHERE e.publication_status = 'published') AS published_episodes
         FROM episodes e WHERE e.season_id = s.id
       ) ep ON true
       WHERE s.anime_id = $1
       ORDER BY s.number ASC`,
      [animeId]
    );
    return ok(res, seasonsRes.rows);
  })
);

const createSeasonSchema = z.object({
  number: z.number().int().min(0).max(1000),
  title: z.string().trim().max(300).nullable().optional(),
  description: z.string().max(20000).nullable().optional(),
  poster_url: nullableUrlSchema,
  release_year: z.number().int().min(1900).max(2100).nullable().optional(),
  expected_episode_count: z.number().int().min(0).max(10000).nullable().optional(),
});

const patchSeasonSchema = createSeasonSchema.partial();

// POST /api/v1/admin/anime/:id/seasons
router.post(
  '/anime/:id/seasons',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    const body = parseBody(createSeasonSchema, req.body);

    const ins = await pool.query(
      `INSERT INTO seasons (anime_id, number, title, description, poster_url, release_year, expected_episode_count)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        animeId,
        body.number,
        body.title ?? null,
        body.description ?? null,
        body.poster_url ?? null,
        body.release_year ?? null,
        body.expected_episode_count ?? null,
      ]
    );
    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'season.create',
      entityType: 'season',
      entityId: ins.rows[0].id,
      details: { anime_id: animeId, number: body.number },
    });
    return ok(res, ins.rows[0], 201);
  })
);

// PATCH /api/v1/admin/seasons/:id
router.patch(
  '/seasons/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const seasonId = assertUuid(req.params.id, 'id');
    const body = parseBody(patchSeasonSchema, req.body);
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(body)) {
      if (v !== undefined) {
        vals.push(v);
        sets.push(`${k} = $${vals.length}`);
      }
    }
    if (sets.length === 0) {
      const existing = await pool.query('SELECT * FROM seasons WHERE id = $1', [seasonId]);
      if (existing.rowCount === 0) throw new ApiError(404, 'SEASON_NOT_FOUND', 'Season not found');
      return ok(res, existing.rows[0]);
    }
    vals.push(seasonId);
    const upd = await pool.query(
      `UPDATE seasons SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    if (upd.rowCount === 0) throw new ApiError(404, 'SEASON_NOT_FOUND', 'Season not found');
    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'season.update',
      entityType: 'season',
      entityId: seasonId,
      details: { fields: Object.keys(body) },
    });
    return ok(res, upd.rows[0]);
  })
);

// DELETE /api/v1/admin/seasons/:id — Удалить пустой сезон
router.delete(
  '/seasons/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const seasonId = assertUuid(req.params.id, 'id');
    const epCount = await pool.query('SELECT COUNT(*)::int AS c FROM episodes WHERE season_id = $1', [seasonId]);
    if (epCount.rows[0].c > 0) {
      throw new ApiError(409, 'SEASON_NOT_EMPTY', 'Season contains episodes; use permanent delete or remove episodes first');
    }
    const del = await pool.query('DELETE FROM seasons WHERE id = $1 RETURNING id', [seasonId]);
    if (del.rowCount === 0) throw new ApiError(404, 'SEASON_NOT_FOUND', 'Season not found');
    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'season.delete',
      entityType: 'season',
      entityId: seasonId,
    });
    return ok(res, { deleted: true, id: seasonId });
  })
);

// DELETE /api/v1/admin/seasons/:id/permanent
router.delete(
  '/seasons/:id/permanent',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const seasonId = assertUuid(req.params.id, 'id');
    const body = parseBody(permanentDeleteSchema, req.body);

    const files = await withTransaction(async (client) => {
      const cur = await client.query('SELECT id, number, title FROM seasons WHERE id = $1', [seasonId]);
      if (cur.rowCount === 0) throw new ApiError(404, 'SEASON_NOT_FOUND', 'Season not found');
      const expected = String(cur.rows[0].number);
      if (body.confirm !== expected && body.confirm !== cur.rows[0].title && body.confirm !== 'DELETE') {
        throw new ApiError(400, 'CONFIRM_MISMATCH', `Confirmation must match season number "${expected}" or "DELETE"`);
      }

      const src = await client.query(
        `SELECT es.storage_path FROM episode_sources es
         JOIN episodes e ON e.id = es.episode_id
         WHERE e.season_id = $1 AND es.storage_path IS NOT NULL`,
        [seasonId]
      );
      await client.query('DELETE FROM seasons WHERE id = $1', [seasonId]);
      await recordAudit(client, {
        actorUserId: req.user.id,
        action: 'season.delete_permanent',
        entityType: 'season',
        entityId: seasonId,
      });
      return src.rows.map((r) => r.storage_path);
    });
    await Promise.all(files.map(removeMediaFileIfExists));
    return ok(res, { deleted: true, id: seasonId });
  })
);

// =============================================================================
// EPISODES CRUD, SOURCES, UPLOAD, SUBTITLES, MARKERS
// =============================================================================
async function fetchAdminEpisodeDetail(episodeId) {
  const res = await pool.query(
    `SELECT e.*, s.number AS season_number, a.slug AS anime_slug, a.title AS anime_title
     FROM episodes e
     JOIN seasons s ON s.id = e.season_id
     JOIN anime a ON a.id = e.anime_id
     WHERE e.id = $1`,
    [episodeId]
  );
  if (res.rowCount === 0) throw new ApiError(404, 'EPISODE_NOT_FOUND', 'Episode not found');
  const ep = res.rows[0];

  const [sources, subtitles, markers, transcodeJobs, castRes] = await Promise.all([
    pool.query(
      'SELECT id, protocol, url, source_name, height, is_default, created_at, updated_at FROM episode_sources WHERE episode_id = $1 ORDER BY is_default DESC, height DESC, created_at ASC',
      [episodeId]
    ),
    pool.query(
      'SELECT id, language_code, label, format, url, created_at FROM episode_subtitles WHERE episode_id = $1 ORDER BY created_at ASC',
      [episodeId]
    ),
    pool.query(
      'SELECT id, kind, start_seconds, end_seconds, updated_at FROM episode_markers WHERE episode_id = $1 ORDER BY start_seconds ASC',
      [episodeId]
    ),
    pool
      .query(
        `SELECT id, status, progress, original_filename, source_width, source_height,
                duration_seconds, qualities, master_playlist_url, error_message,
                started_at, finished_at, created_at
         FROM video_transcode_jobs
         WHERE episode_id = $1
         ORDER BY created_at DESC
         LIMIT 10`,
        [episodeId]
      )
      .catch(() => ({ rows: [] })),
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

  return {
    ...ep,
    dubbing: config.brandName,
    sources: sources.rows,
    subtitles: subtitles.rows,
    markers: markers.rows,
    transcode_jobs: transcodeJobs.rows,
    cast: castRes.rows,
  };
}

const episodeCastItemSchema = z
  .object({
    character_name: z.string().trim().min(1).max(160),
    member_id: uuidSchema.optional(),
    username: z.string().trim().min(1).max(60).optional(),
    sort_order: z.number().int().min(0).max(10000).optional(),
  })
  .refine((v) => Boolean(v.member_id || v.username), {
    message: 'Each cast row must specify member_id or username',
  });

async function syncEpisodeCast(client, episodeId, castItems) {
  await client.query('DELETE FROM episode_cast WHERE episode_id = $1', [episodeId]);
  if (!castItems || castItems.length === 0) return;

  for (let i = 0; i < castItems.length; i += 1) {
    const item = castItems[i];
    let memberId = item.member_id || null;
    if (!memberId && item.username) {
      const cleanUser = item.username.replace(/^@/, '').trim();
      const mRes = await client.query(
        'SELECT id FROM team_members WHERE lower(username) = lower($1) LIMIT 1',
        [cleanUser]
      );
      if (mRes.rowCount === 0) {
        throw new ApiError(400, 'TEAM_MEMBER_NOT_FOUND', `Участник команды "${cleanUser}" не найден`);
      }
      memberId = mRes.rows[0].id;
    }
    const sortOrder = item.sort_order ?? i;
    await client.query(
      `INSERT INTO episode_cast (episode_id, character_name, member_id, sort_order)
       VALUES ($1, $2, $3, $4)`,
      [episodeId, item.character_name.trim(), memberId, sortOrder]
    );
  }
}

// GET /api/v1/admin/seasons/:id/episodes
router.get(
  '/seasons/:id/episodes',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const seasonId = assertUuid(req.params.id, 'id');
    const eps = await pool.query(
      `SELECT e.*,
              COALESCE(src.source_count, 0)::int AS source_count
       FROM episodes e
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS source_count FROM episode_sources es WHERE es.episode_id = e.id
       ) src ON true
       WHERE e.season_id = $1
       ORDER BY e.number ASC`,
      [seasonId]
    );
    return ok(res, eps.rows);
  })
);

const createEpisodeSchema = z.object({
  number: z.number().int().min(1).max(100000),
  display_number: z.string().trim().max(30).nullable().optional(),
  title: z.string().trim().max(300).nullable().optional(),
  description: z.string().max(20000).nullable().optional(),
  thumbnail_url: nullableUrlSchema,
  duration_seconds: z.number().int().min(1).max(86400).nullable().optional(),
  original_air_date: nullableDateSchema,
  publication_status: z.enum(ENUMS.publication_status).optional(),
  scheduled_publish_at: z.string().datetime({ offset: true }).nullable().optional(),
  cast: z.array(episodeCastItemSchema).max(200).optional(),
});

const patchEpisodeSchema = createEpisodeSchema.partial();

// POST /api/v1/admin/seasons/:id/episodes
router.post(
  '/seasons/:id/episodes',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const seasonId = assertUuid(req.params.id, 'id');
    const body = parseBody(createEpisodeSchema, req.body);

    const episodeId = await withTransaction(async (client) => {
      const seasonRes = await client.query('SELECT id, anime_id FROM seasons WHERE id = $1', [seasonId]);
      if (seasonRes.rowCount === 0) throw new ApiError(404, 'SEASON_NOT_FOUND', 'Season not found');
      const animeId = seasonRes.rows[0].anime_id;
      const pubStatus = body.publication_status || 'draft';

      const ins = await client.query(
        `INSERT INTO episodes (
           season_id, anime_id, number, display_number, title, description,
           thumbnail_url, duration_seconds, original_air_date,
           publication_status, scheduled_publish_at, published_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING id`,
        [
          seasonId,
          animeId,
          body.number,
          body.display_number ?? null,
          body.title ?? null,
          body.description ?? null,
          body.thumbnail_url ?? null,
          body.duration_seconds ?? null,
          body.original_air_date ?? null,
          pubStatus,
          body.scheduled_publish_at ?? null,
          pubStatus === 'published' ? new Date() : null,
        ]
      );
      const newId = ins.rows[0].id;

      if (body.cast !== undefined) {
        await syncEpisodeCast(client, newId, body.cast);
      }

      await recordAudit(client, {
        actorUserId: req.user.id,
        action: 'episode.create',
        entityType: 'episode',
        entityId: newId,
        details: { season_id: seasonId, number: body.number, cast_count: body.cast?.length ?? 0 },
      });
      return newId;
    });
    return ok(res, await fetchAdminEpisodeDetail(episodeId), 201);
  })
);

// GET /api/v1/admin/episodes/:id
router.get(
  '/episodes/:id',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    return ok(res, await fetchAdminEpisodeDetail(episodeId));
  })
);

// PATCH /api/v1/admin/episodes/:id
router.patch(
  '/episodes/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    const body = parseBody(patchEpisodeSchema, req.body);

    await withTransaction(async (client) => {
      const cur = await client.query(
        'SELECT id, anime_id, number, title, publication_status, published_at FROM episodes WHERE id = $1',
        [episodeId]
      );
      if (cur.rowCount === 0) throw new ApiError(404, 'EPISODE_NOT_FOUND', 'Episode not found');
      const prev = cur.rows[0];

      const sets = [];
      const vals = [];
      for (const [k, v] of Object.entries(body)) {
        if (k === 'cast') continue;
        if (v !== undefined) {
          vals.push(v);
          sets.push(`${k} = $${vals.length}`);
        }
      }
      const justPublished = body.publication_status === 'published' && prev.publication_status !== 'published';
      if (body.publication_status === 'published' && !prev.published_at) {
        sets.push('published_at = now()');
      }

      if (sets.length > 0) {
        vals.push(episodeId);
        await client.query(`UPDATE episodes SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
      }

      if (body.cast !== undefined) {
        await syncEpisodeCast(client, episodeId, body.cast);
      }

      if (sets.length > 0 || body.cast !== undefined) {
        await recordAudit(client, {
          actorUserId: req.user.id,
          action: 'episode.update',
          entityType: 'episode',
          entityId: episodeId,
          details: { fields: Object.keys(body) },
        });
      }

      if (justPublished) {
        const animeRow = await client.query('SELECT title, slug FROM anime WHERE id = $1', [prev.anime_id]);
        const aTitle = animeRow.rows[0]?.title || 'Anime';
        const epNum = body.number ?? prev.number;
        const epTitle = body.title ?? prev.title;
        await client.query(
          `INSERT INTO notifications (user_id, kind, title, body, link_url, payload)
           SELECT ual.user_id, 'new_episode', $2, $3, $4, $5::jsonb
           FROM user_anime_lists ual
           JOIN user_settings us ON us.user_id = ual.user_id
           WHERE ual.anime_id = $1 AND us.notify_new_episodes = true
             AND (ual.is_saved = true OR ual.status IN ('watching', 'planned', 'rewatching'))`,
          [
            prev.anime_id,
            `${aTitle} — серия ${epNum}`,
            epTitle ? `Доступна серия: ${epTitle}` : `Вышла ${epNum}-я серия в озвучке ${config.brandName}`,
            `/watch/${episodeId}`,
            JSON.stringify({ anime_id: prev.anime_id, episode_id: episodeId, number: epNum }),
          ]
        );
      }
    });

    return ok(res, await fetchAdminEpisodeDetail(episodeId));
  })
);

// PUT /api/v1/admin/episodes/:id/cast — Обновить состав озвучки серии
const putEpisodeCastSchema = z.object({
  cast: z.array(episodeCastItemSchema).max(200),
});

router.put(
  '/episodes/:id/cast',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    const body = parseBody(putEpisodeCastSchema, req.body);

    await withTransaction(async (client) => {
      const cur = await client.query('SELECT id FROM episodes WHERE id = $1', [episodeId]);
      if (cur.rowCount === 0) throw new ApiError(404, 'EPISODE_NOT_FOUND', 'Episode not found');
      await syncEpisodeCast(client, episodeId, body.cast);
      await recordAudit(client, {
        actorUserId: req.user.id,
        action: 'episode.cast_update',
        entityType: 'episode',
        entityId: episodeId,
        details: { count: body.cast.length },
      });
    });

    return ok(res, await fetchAdminEpisodeDetail(episodeId));
  })
);

// DELETE /api/v1/admin/episodes/:id — Архивировать серию
router.delete(
  '/episodes/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    const upd = await pool.query(
      `UPDATE episodes SET publication_status = 'archived' WHERE id = $1 RETURNING id`,
      [episodeId]
    );
    if (upd.rowCount === 0) throw new ApiError(404, 'EPISODE_NOT_FOUND', 'Episode not found');
    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'episode.archive',
      entityType: 'episode',
      entityId: episodeId,
    });
    return ok(res, { id: episodeId, publication_status: 'archived' });
  })
);

// DELETE /api/v1/admin/episodes/:id/permanent
router.delete(
  '/episodes/:id/permanent',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    const body = parseBody(permanentDeleteSchema, req.body);

    const files = await withTransaction(async (client) => {
      const cur = await client.query('SELECT id, number, title FROM episodes WHERE id = $1', [episodeId]);
      if (cur.rowCount === 0) throw new ApiError(404, 'EPISODE_NOT_FOUND', 'Episode not found');
      const expected = String(cur.rows[0].number);
      if (body.confirm !== expected && body.confirm !== cur.rows[0].title && body.confirm !== 'DELETE') {
        throw new ApiError(400, 'CONFIRM_MISMATCH', `Confirmation must match episode number "${expected}" or "DELETE"`);
      }
      const src = await client.query(
        'SELECT storage_path FROM episode_sources WHERE episode_id = $1 AND storage_path IS NOT NULL',
        [episodeId]
      );
      await client.query('DELETE FROM episodes WHERE id = $1', [episodeId]);
      await recordAudit(client, {
        actorUserId: req.user.id,
        action: 'episode.delete_permanent',
        entityType: 'episode',
        entityId: episodeId,
      });
      return src.rows.map((r) => r.storage_path);
    });
    await Promise.all(files.map(removeMediaFileIfExists));
    return ok(res, { deleted: true, id: episodeId });
  })
);

// POST /api/v1/admin/episodes/:id/sources — Добавить прямую ссылку MP4/HLS/DASH
const createSourceSchema = z.object({
  protocol: z.enum(ENUMS.protocol).optional().default('mp4'),
  url: z.string().trim().url().max(4000),
  source_name: z.string().trim().min(1).max(50).optional().default('main'),
  height: z.number().int().min(0).max(8640).optional().default(1080),
  is_default: z.boolean().optional(),
});

router.post(
  '/episodes/:id/sources',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    const body = parseBody(createSourceSchema, req.body);

    const created = await withTransaction(async (client) => {
      const ep = await client.query('SELECT id FROM episodes WHERE id = $1', [episodeId]);
      if (ep.rowCount === 0) throw new ApiError(404, 'EPISODE_NOT_FOUND', 'Episode not found');

      const existingCount = await client.query(
        'SELECT COUNT(*)::int AS c FROM episode_sources WHERE episode_id = $1',
        [episodeId]
      );
      const shouldBeDefault = body.is_default ?? existingCount.rows[0].c === 0;
      if (shouldBeDefault) {
        await client.query('UPDATE episode_sources SET is_default = false WHERE episode_id = $1', [episodeId]);
      }

      const ins = await client.query(
        `INSERT INTO episode_sources (episode_id, protocol, url, source_name, height, is_default)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, episode_id, protocol, url, source_name, height, is_default, created_at`,
        [episodeId, body.protocol, body.url, body.source_name, body.height, shouldBeDefault]
      );
      await recordAudit(client, {
        actorUserId: req.user.id,
        action: 'source.create',
        entityType: 'episode_source',
        entityId: ins.rows[0].id,
        details: { episode_id: episodeId, protocol: body.protocol, height: body.height },
      });
      return ins.rows[0];
    });
    return ok(res, created, 201);
  })
);

// POST /api/v1/admin/episodes/:id/upload-hls — Загрузить мастер-видео на диск и поставить в очередь HLS (202 Accepted)
router.post(
  '/episodes/:id/upload-hls',
  ...requireAdmin,
  hlsSourceUpload.single('file'),
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    if (!req.file) throw new ApiError(400, 'FILE_REQUIRED', 'Video file is required');

    try {
      const ep = await pool.query('SELECT id FROM episodes WHERE id = $1', [episodeId]);
      if (ep.rowCount === 0) throw new ApiError(404, 'EPISODE_NOT_FOUND', 'Episode not found');

      const sourceName = String(req.body.source_name || 'main').trim().slice(0, 50) || 'main';
      const deleteSourceAfter =
        req.body.delete_source_after !== undefined
          ? String(req.body.delete_source_after).toLowerCase() !== 'false'
          : config.hlsDeleteSourceAfter;

      const job = await enqueueHlsTranscodeJob({
        episodeId,
        createdBy: req.user.id,
        originalFilename: req.file.originalname || path.basename(req.file.path),
        inputPath: req.file.path,
        inputSizeBytes: req.file.size,
        sourceName,
        deleteSourceAfter,
      });

      await recordAudit(pool, {
        actorUserId: req.user.id,
        action: 'hls.upload_enqueued',
        entityType: 'video_transcode_job',
        entityId: job.id,
        details: { episode_id: episodeId, bytes: req.file.size, source_name: sourceName },
      });

      return ok(
        res,
        {
          job_id: job.id,
          episode_id: job.episode_id,
          status: job.status,
          progress: job.progress,
          original_filename: job.original_filename,
          status_url: `/api/v1/admin/transcode-jobs/${job.id}`,
          created_at: job.created_at,
        },
        202
      );
    } catch (err) {
      await removeMediaFileIfExists(req.file.path);
      throw err;
    }
  })
);

// GET /api/v1/admin/transcode-jobs — Список задач транскодирования HLS
router.get(
  '/transcode-jobs',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 20, maxLimit: 100 });
    const where = ['1=1'];
    const params = [];

    if (req.query.episode_id) {
      params.push(assertUuid(req.query.episode_id, 'episode_id'));
      where.push(`j.episode_id = $${params.length}`);
    }
    if (req.query.status) {
      const st = String(req.query.status);
      if (!['pending', 'processing', 'ready', 'failed'].includes(st)) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid transcode status filter');
      }
      params.push(st);
      where.push(`j.status = $${params.length}`);
    }

    const whereSql = where.join(' AND ');
    const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM video_transcode_jobs j WHERE ${whereSql}`, params);
    const listRes = await pool.query(
      `SELECT j.id, j.episode_id, j.source_id, j.status, j.progress, j.original_filename,
              j.input_size_bytes, j.source_width, j.source_height, j.duration_seconds,
              j.qualities, j.master_playlist_path, j.master_playlist_url, j.error_message,
              j.attempts, j.started_at, j.finished_at, j.created_at, j.updated_at,
              e.number AS episode_number, a.title AS anime_title
       FROM video_transcode_jobs j
       JOIN episodes e ON e.id = j.episode_id
       JOIN anime a ON a.id = e.anime_id
       WHERE ${whereSql}
       ORDER BY j.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );
    return paginated(res, { items: listRes.rows, page, limit, total: countRes.rows[0].total });
  })
);

// GET /api/v1/admin/transcode-jobs/:id — Статус и прогресс одной задачи HLS
router.get(
  '/transcode-jobs/:id',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const jobId = assertUuid(req.params.id, 'id');
    const result = await pool.query(
      `SELECT id, episode_id, source_id, status, progress, original_filename,
              input_size_bytes, source_width, source_height, duration_seconds,
              qualities, master_playlist_path, master_playlist_url, error_message,
              attempts, started_at, finished_at, created_at, updated_at
       FROM video_transcode_jobs
       WHERE id = $1`,
      [jobId]
    );
    if (result.rowCount === 0) {
      throw new ApiError(404, 'JOB_NOT_FOUND', 'Transcode job not found');
    }
    return ok(res, result.rows[0]);
  })
);

// POST /api/v1/admin/transcode-jobs/:id/retry — Повторить неудачное транскодирование
router.post(
  '/transcode-jobs/:id/retry',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const jobId = assertUuid(req.params.id, 'id');
    const upd = await pool.query(
      `UPDATE video_transcode_jobs
       SET status = 'pending', progress = 0, error_message = NULL, finished_at = NULL
       WHERE id = $1 AND status = 'failed'
       RETURNING id, status, progress`,
      [jobId]
    );
    if (upd.rowCount === 0) {
      throw new ApiError(404, 'JOB_NOT_RETRYABLE', 'Failed transcode job not found');
    }
    setImmediate(() => hlsWorker.kick());
    return ok(res, upd.rows[0], 202);
  })
);

// POST /api/v1/admin/episodes/:id/upload — Загрузить MP4 на диск сервера
router.post(
  '/episodes/:id/upload',
  ...requireAdmin,
  videoUpload.single('file'),
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    if (!req.file) throw new ApiError(400, 'FILE_REQUIRED', 'MP4 video file is required');

    try {
      const isMp4 = await detectMp4File(req.file.path);
      if (!isMp4) {
        throw new ApiError(400, 'INVALID_MP4', 'Uploaded file is not a valid MP4 container');
      }

      const height = Math.min(8640, Math.max(0, Number.parseInt(String(req.body.height ?? '1080'), 10) || 1080));
      const sourceName = String(req.body.source_name || 'main').trim().slice(0, 50) || 'main';
      const filename = path.basename(req.file.path);
      const publicUrl = `${config.apiPublicUrl}/media/videos/${filename}`;

      const created = await withTransaction(async (client) => {
        const ep = await client.query('SELECT id FROM episodes WHERE id = $1', [episodeId]);
        if (ep.rowCount === 0) throw new ApiError(404, 'EPISODE_NOT_FOUND', 'Episode not found');

        const existingCount = await client.query(
          'SELECT COUNT(*)::int AS c FROM episode_sources WHERE episode_id = $1',
          [episodeId]
        );
        const shouldBeDefault = existingCount.rows[0].c === 0;
        if (shouldBeDefault) {
          await client.query('UPDATE episode_sources SET is_default = false WHERE episode_id = $1', [episodeId]);
        }

        const ins = await client.query(
          `INSERT INTO episode_sources (episode_id, protocol, url, storage_path, source_name, height, is_default)
           VALUES ($1, 'mp4', $2, $3, $4, $5, $6)
           RETURNING id, episode_id, protocol, url, source_name, height, is_default, created_at`,
          [episodeId, publicUrl, req.file.path, sourceName, height, shouldBeDefault]
        );
        await recordAudit(client, {
          actorUserId: req.user.id,
          action: 'source.upload_mp4',
          entityType: 'episode_source',
          entityId: ins.rows[0].id,
          details: { episode_id: episodeId, bytes: req.file.size, height },
        });
        return ins.rows[0];
      });

      return ok(res, created, 201);
    } catch (err) {
      await removeMediaFileIfExists(req.file.path);
      throw err;
    }
  })
);

// PATCH /api/v1/admin/sources/:id
const patchSourceSchema = z.object({
  source_name: z.string().trim().min(1).max(50).optional(),
  height: z.number().int().min(0).max(8640).optional(),
  url: z.string().trim().url().max(4000).optional(),
  is_default: z.boolean().optional(),
});

router.patch(
  '/sources/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const sourceId = assertUuid(req.params.id, 'id');
    const body = parseBody(patchSourceSchema, req.body);

    const updated = await withTransaction(async (client) => {
      const cur = await client.query('SELECT * FROM episode_sources WHERE id = $1', [sourceId]);
      if (cur.rowCount === 0) throw new ApiError(404, 'SOURCE_NOT_FOUND', 'Video source not found');

      if (body.is_default === true) {
        await client.query(
          'UPDATE episode_sources SET is_default = false WHERE episode_id = $1 AND id <> $2',
          [cur.rows[0].episode_id, sourceId]
        );
      }

      const sets = [];
      const vals = [];
      for (const [k, v] of Object.entries(body)) {
        if (v !== undefined) {
          vals.push(v);
          sets.push(`${k} = $${vals.length}`);
        }
      }
      if (sets.length === 0) return cur.rows[0];

      vals.push(sourceId);
      const upd = await client.query(
        `UPDATE episode_sources SET ${sets.join(', ')} WHERE id = $${vals.length}
         RETURNING id, episode_id, protocol, url, source_name, height, is_default, updated_at`,
        vals
      );
      return upd.rows[0];
    });
    return ok(res, updated);
  })
);

// DELETE /api/v1/admin/sources/:id
router.delete(
  '/sources/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const sourceId = assertUuid(req.params.id, 'id');
    const del = await pool.query(
      'DELETE FROM episode_sources WHERE id = $1 RETURNING id, episode_id, storage_path',
      [sourceId]
    );
    if (del.rowCount === 0) throw new ApiError(404, 'SOURCE_NOT_FOUND', 'Video source not found');
    await removeMediaFileIfExists(del.rows[0].storage_path);
    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'source.delete',
      entityType: 'episode_source',
      entityId: sourceId,
    });
    return ok(res, { deleted: true, id: sourceId });
  })
);

// GET /api/v1/admin/sources/:id/preview — Получить ссылку предпросмотра на 5 минут
router.get(
  '/sources/:id/preview',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const sourceId = assertUuid(req.params.id, 'id');
    const src = await pool.query('SELECT id, protocol, height FROM episode_sources WHERE id = $1', [sourceId]);
    if (src.rowCount === 0) throw new ApiError(404, 'SOURCE_NOT_FOUND', 'Video source not found');
    const token = signPreviewToken(sourceId);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    return ok(res, {
      source_id: sourceId,
      preview_url: `${config.apiPublicUrl}/media/preview/${token}`,
      expires_at: expiresAt,
      expires_in_seconds: 300,
    });
  })
);

// POST /api/v1/admin/episodes/:id/subtitles
const subtitleSchema = z.object({
  language_code: z.string().regex(LANG_RE),
  label: z.string().trim().min(1).max(100),
  format: z.enum(ENUMS.subtitle_format).optional().default('vtt'),
  url: z.string().trim().url().max(4000),
});

router.post(
  '/episodes/:id/subtitles',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    const body = parseBody(subtitleSchema, req.body);
    const ins = await pool.query(
      `INSERT INTO episode_subtitles (episode_id, language_code, label, format, url)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, episode_id, language_code, label, format, url, created_at`,
      [episodeId, body.language_code, body.label, body.format, body.url]
    );
    return ok(res, ins.rows[0], 201);
  })
);

// DELETE /api/v1/admin/subtitles/:id
router.delete(
  '/subtitles/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const subtitleId = assertUuid(req.params.id, 'id');
    const del = await pool.query('DELETE FROM episode_subtitles WHERE id = $1 RETURNING id', [subtitleId]);
    if (del.rowCount === 0) throw new ApiError(404, 'SUBTITLE_NOT_FOUND', 'Subtitle not found');
    return ok(res, { deleted: true, id: subtitleId });
  })
);

// PUT & DELETE /api/v1/admin/episodes/:id/markers/:kind
const markerSchema = z
  .object({
    start_seconds: z.number().int().min(0),
    end_seconds: z.number().int().min(1),
  })
  .refine((d) => d.end_seconds > d.start_seconds, {
    message: 'end_seconds must be greater than start_seconds',
  });

router.put(
  '/episodes/:id/markers/:kind',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    const kind = String(req.params.kind);
    if (!ENUMS.marker_kind.includes(kind)) {
      throw new ApiError(400, 'INVALID_MARKER_KIND', 'Marker kind must be intro, outro, or recap');
    }
    const body = parseBody(markerSchema, req.body);
    const saved = await pool.query(
      `INSERT INTO episode_markers (episode_id, kind, start_seconds, end_seconds)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (episode_id, kind) DO UPDATE SET
         start_seconds = EXCLUDED.start_seconds,
         end_seconds = EXCLUDED.end_seconds
       RETURNING id, episode_id, kind, start_seconds, end_seconds, updated_at`,
      [episodeId, kind, body.start_seconds, body.end_seconds]
    );
    return ok(res, saved.rows[0]);
  })
);

router.delete(
  '/episodes/:id/markers/:kind',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    const kind = String(req.params.kind);
    if (!ENUMS.marker_kind.includes(kind)) {
      throw new ApiError(400, 'INVALID_MARKER_KIND', 'Marker kind must be intro, outro, or recap');
    }
    const del = await pool.query(
      'DELETE FROM episode_markers WHERE episode_id = $1 AND kind = $2 RETURNING id',
      [episodeId, kind]
    );
    if (del.rowCount === 0) throw new ApiError(404, 'MARKER_NOT_FOUND', 'Marker not found');
    return ok(res, { deleted: true, kind });
  })
);

// POST /api/v1/admin/images — Загрузить постер, баннер или превью PNG/JPEG/WebP
router.post(
  '/images',
  ...requireAdmin,
  imageUpload.single('file'),
  asyncHandler(async (req, res) => {
    const saved = await saveValidatedImage(req.file, 'images');
    return ok(res, { url: saved.url, path: saved.relativePath, mime: saved.mime, size: saved.size }, 201);
  })
);

// POST /api/v1/admin/ai-autofill — Gemini AI metadata autofill
const aiAutofillSchema = z.object({
  title: z.string().trim().max(300).optional(),
  title_original: z.string().trim().max(300).optional(),
  slug: z.string().trim().max(200).optional(),
});

router.post(
  '/ai-autofill',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(aiAutofillSchema, req.body);
    const [genresRes, tagsRes] = await Promise.all([
      pool.query('SELECT id, slug FROM genres'),
      pool.query('SELECT id, slug FROM tags'),
    ]);
    const suggestion = await aiAutofillAnime({
      title: body.title,
      titleOriginal: body.title_original,
      slug: body.slug,
      availableGenres: genresRes.rows,
      availableTags: tagsRes.rows,
    });
    return ok(res, suggestion);
  })
);

export default router;

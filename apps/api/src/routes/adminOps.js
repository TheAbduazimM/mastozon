import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { ApiError, asyncHandler, ok, paginated } from '../middleware/errorHandler.js';
import {
  assertUuid,
  ENUMS,
  nullableUrlSchema,
  parseBody,
  parseBoolParam,
  parsePagination,
  SLUG_RE,
} from '../middleware/validate.js';
import { recordAudit } from '../services/auditService.js';

const router = Router();
const requireStaff = [requireAuth, requireRole('admin', 'moderator')];
const requireAdmin = [requireAuth, requireRole('admin')];

// =============================================================================
// PUBLIC CLIENT CONFIG & OVERVIEW
// =============================================================================
// GET /api/v1/admin/client-config — Публичные параметры входа и загрузки
router.get(
  '/client-config',
  asyncHandler(async (_req, res) => {
    return ok(res, {
      brand_name: config.brandName,
      google_client_id: config.googleClientId || null,
      yandex_client_id: config.yandexClientId || null,
      telegram_bot_username: config.telegramBotUsername || null,
      telegram_oidc_enabled: Boolean(config.telegramClientId && config.telegramClientSecret),
      dev_login_enabled: config.enableDevLogin,
      ai_autofill_enabled: Boolean(config.geminiApiKey),
      max_image_bytes: config.maxImageBytes,
      max_video_bytes: config.maxVideoBytes,
      media_base_url: config.apiPublicUrl,
      scheduler_enabled: config.schedulerEnabled,
    });
  })
);

// GET /api/v1/admin/overview — Сводка панели с учётом роли
router.get(
  '/overview',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const [countsRes, recentReportsRes, recentAnimeRes] = await Promise.all([
      pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM anime) AS anime,
          (SELECT COUNT(*)::int FROM anime WHERE publication_status = 'published') AS published_anime,
          (SELECT COUNT(*)::int FROM anime WHERE publication_status = 'draft') AS draft_anime,
          (SELECT COUNT(*)::int FROM episodes) AS episodes,
          (SELECT COUNT(*)::int FROM episodes WHERE publication_status = 'draft' AND scheduled_publish_at IS NOT NULL) AS scheduled_episodes,
          (SELECT COUNT(*)::int FROM users) AS users,
          (SELECT COUNT(*)::int FROM users WHERE is_banned = true) AS banned_users,
          (SELECT COUNT(*)::int FROM comments WHERE deleted_at IS NULL) AS comments,
          (SELECT COUNT(*)::int FROM comments WHERE deleted_at IS NULL AND moderation_status = 'pending') AS pending_comments,
          (SELECT COUNT(*)::int FROM reports WHERE status = 'open') AS open_reports
      `),
      pool.query(`
        SELECT r.id, r.reason, r.status, r.created_at,
               COALESCE(a.title, a2.title) AS anime_title
        FROM reports r
        LEFT JOIN anime a ON a.id = r.anime_id
        LEFT JOIN episodes e ON e.id = r.episode_id
        LEFT JOIN anime a2 ON a2.id = e.anime_id
        WHERE r.status IN ('open', 'in_review')
        ORDER BY r.created_at DESC
        LIMIT 8
      `),
      pool.query(`
        SELECT a.id, a.slug, a.title, a.poster_url, a.format, a.release_year,
               a.publication_status, a.updated_at,
               (SELECT COUNT(*)::int FROM episodes e WHERE e.anime_id = a.id AND e.publication_status = 'published') AS available_episode_count
        FROM anime a
        ORDER BY a.updated_at DESC
        LIMIT 6
      `),
    ]);

    return ok(res, {
      role: req.user.role,
      counts: countsRes.rows[0],
      recent_reports: recentReportsRes.rows,
      recent_anime: recentAnimeRes.rows,
    });
  })
);

// =============================================================================
// TAXONOMY: GENRES, TAGS, STUDIOS
// =============================================================================
const genreCreateSchema = z.object({
  slug: z.string().trim().min(1).max(80).regex(SLUG_RE),
  name_uz: z.string().trim().min(1).max(100),
  name_ru: z.string().trim().max(100).nullable().optional(),
  name_en: z.string().trim().max(100).nullable().optional(),
});
const genrePatchSchema = genreCreateSchema.partial();

router.post(
  '/genres',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(genreCreateSchema, req.body);
    const ins = await pool.query(
      `INSERT INTO genres (slug, name_uz, name_ru, name_en) VALUES ($1, $2, $3, $4)
       RETURNING id, slug, name_uz, name_ru, name_en`,
      [body.slug, body.name_uz, body.name_ru ?? null, body.name_en ?? null]
    );
    await recordAudit(pool, { actorUserId: req.user.id, action: 'genre.create', entityType: 'genre', entityId: ins.rows[0].id });
    return ok(res, ins.rows[0], 201);
  })
);

router.patch(
  '/genres/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const id = assertUuid(req.params.id, 'id');
    const body = parseBody(genrePatchSchema, req.body);
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(body)) {
      if (v !== undefined) {
        vals.push(v);
        sets.push(`${k} = $${vals.length}`);
      }
    }
    if (sets.length === 0) {
      const cur = await pool.query('SELECT id, slug, name_uz, name_ru, name_en FROM genres WHERE id = $1', [id]);
      if (cur.rowCount === 0) throw new ApiError(404, 'GENRE_NOT_FOUND', 'Genre not found');
      return ok(res, cur.rows[0]);
    }
    vals.push(id);
    const upd = await pool.query(
      `UPDATE genres SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING id, slug, name_uz, name_ru, name_en`,
      vals
    );
    if (upd.rowCount === 0) throw new ApiError(404, 'GENRE_NOT_FOUND', 'Genre not found');
    return ok(res, upd.rows[0]);
  })
);

router.delete(
  '/genres/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const id = assertUuid(req.params.id, 'id');
    const del = await pool.query('DELETE FROM genres WHERE id = $1 RETURNING id', [id]);
    if (del.rowCount === 0) throw new ApiError(404, 'GENRE_NOT_FOUND', 'Genre not found');
    await recordAudit(pool, { actorUserId: req.user.id, action: 'genre.delete', entityType: 'genre', entityId: id });
    return ok(res, { deleted: true, id });
  })
);

const tagCreateSchema = z.object({
  slug: z.string().trim().min(1).max(80).regex(SLUG_RE),
  name_uz: z.string().trim().min(1).max(100),
  name_ru: z.string().trim().max(100).nullable().optional(),
  name_en: z.string().trim().max(100).nullable().optional(),
  description: z.string().max(1000).nullable().optional(),
  is_spoiler: z.boolean().optional().default(false),
});
const tagPatchSchema = tagCreateSchema.partial();

router.post(
  '/tags',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(tagCreateSchema, req.body);
    const ins = await pool.query(
      `INSERT INTO tags (slug, name_uz, name_ru, name_en, description, is_spoiler)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, slug, name_uz, name_ru, name_en, description, is_spoiler`,
      [body.slug, body.name_uz, body.name_ru ?? null, body.name_en ?? null, body.description ?? null, body.is_spoiler]
    );
    await recordAudit(pool, { actorUserId: req.user.id, action: 'tag.create', entityType: 'tag', entityId: ins.rows[0].id });
    return ok(res, ins.rows[0], 201);
  })
);

router.patch(
  '/tags/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const id = assertUuid(req.params.id, 'id');
    const body = parseBody(tagPatchSchema, req.body);
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(body)) {
      if (v !== undefined) {
        vals.push(v);
        sets.push(`${k} = $${vals.length}`);
      }
    }
    if (sets.length === 0) {
      const cur = await pool.query('SELECT id, slug, name_uz, name_ru, name_en, description, is_spoiler FROM tags WHERE id = $1', [id]);
      if (cur.rowCount === 0) throw new ApiError(404, 'TAG_NOT_FOUND', 'Tag not found');
      return ok(res, cur.rows[0]);
    }
    vals.push(id);
    const upd = await pool.query(
      `UPDATE tags SET ${sets.join(', ')} WHERE id = $${vals.length}
       RETURNING id, slug, name_uz, name_ru, name_en, description, is_spoiler`,
      vals
    );
    if (upd.rowCount === 0) throw new ApiError(404, 'TAG_NOT_FOUND', 'Tag not found');
    return ok(res, upd.rows[0]);
  })
);

router.delete(
  '/tags/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const id = assertUuid(req.params.id, 'id');
    const del = await pool.query('DELETE FROM tags WHERE id = $1 RETURNING id', [id]);
    if (del.rowCount === 0) throw new ApiError(404, 'TAG_NOT_FOUND', 'Tag not found');
    await recordAudit(pool, { actorUserId: req.user.id, action: 'tag.delete', entityType: 'tag', entityId: id });
    return ok(res, { deleted: true, id });
  })
);

const studioCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  website_url: nullableUrlSchema,
});
const studioPatchSchema = studioCreateSchema.partial();

router.post(
  '/studios',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseBody(studioCreateSchema, req.body);
    const ins = await pool.query(
      `INSERT INTO studios (name, website_url) VALUES ($1, $2) RETURNING id, name, website_url`,
      [body.name, body.website_url ?? null]
    );
    await recordAudit(pool, { actorUserId: req.user.id, action: 'studio.create', entityType: 'studio', entityId: ins.rows[0].id });
    return ok(res, ins.rows[0], 201);
  })
);

router.patch(
  '/studios/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const id = assertUuid(req.params.id, 'id');
    const body = parseBody(studioPatchSchema, req.body);
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(body)) {
      if (v !== undefined) {
        vals.push(v);
        sets.push(`${k} = $${vals.length}`);
      }
    }
    if (sets.length === 0) {
      const cur = await pool.query('SELECT id, name, website_url FROM studios WHERE id = $1', [id]);
      if (cur.rowCount === 0) throw new ApiError(404, 'STUDIO_NOT_FOUND', 'Studio not found');
      return ok(res, cur.rows[0]);
    }
    vals.push(id);
    const upd = await pool.query(
      `UPDATE studios SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING id, name, website_url`,
      vals
    );
    if (upd.rowCount === 0) throw new ApiError(404, 'STUDIO_NOT_FOUND', 'Studio not found');
    return ok(res, upd.rows[0]);
  })
);

router.delete(
  '/studios/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const id = assertUuid(req.params.id, 'id');
    const del = await pool.query('DELETE FROM studios WHERE id = $1 RETURNING id', [id]);
    if (del.rowCount === 0) throw new ApiError(404, 'STUDIO_NOT_FOUND', 'Studio not found');
    await recordAudit(pool, { actorUserId: req.user.id, action: 'studio.delete', entityType: 'studio', entityId: id });
    return ok(res, { deleted: true, id });
  })
);

// =============================================================================
// USERS & AUDIT LOG
// =============================================================================
router.get(
  '/users',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 25, maxLimit: 100 });
    const where = ['1=1'];
    const params = [];

    if (req.query.q && String(req.query.q).trim()) {
      params.push(String(req.query.q).trim());
      const i = params.length;
      where.push(`(username ILIKE '%' || $${i} || '%' OR display_name ILIKE '%' || $${i} || '%' OR email ILIKE '%' || $${i} || '%')`);
    }
    if (req.query.role) {
      const role = String(req.query.role);
      if (!ENUMS.role.includes(role)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid role filter');
      params.push(role);
      where.push(`role = $${params.length}`);
    }
    const isBanned = parseBoolParam(req.query.is_banned);
    if (isBanned !== undefined) {
      params.push(isBanned);
      where.push(`is_banned = $${params.length}`);
    }

    const whereSql = where.join(' AND ');
    const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM users WHERE ${whereSql}`, params);
    const listRes = await pool.query(
      `SELECT id, email, username, display_name, avatar_url, role, is_banned, ban_reason,
              COALESCE(can_view_analytics_pii, false) AS can_view_analytics_pii,
              last_login_at, created_at
       FROM users
       WHERE ${whereSql}
       ORDER BY created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );
    return paginated(res, { items: listRes.rows, page, limit, total: countRes.rows[0].total });
  })
);

const patchUserSchema = z.object({
  role: z.enum(ENUMS.role).optional(),
  is_banned: z.boolean().optional(),
  ban_reason: z.string().max(1000).nullable().optional(),
  can_view_analytics_pii: z.boolean().optional(),
});

router.patch(
  '/users/:id',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const targetId = assertUuid(req.params.id, 'id');
    const body = parseBody(patchUserSchema, req.body);

    if (body.can_view_analytics_pii !== undefined && !req.user.can_view_analytics_pii) {
      throw new ApiError(403, 'ANALYTICS_PII_FORBIDDEN', 'Only a PII-authorized admin can change analytics PII permissions');
    }
    if (targetId === req.user.id && (body.is_banned === true || (body.role && body.role !== 'admin'))) {
      throw new ApiError(400, 'CANNOT_DEMOTE_SELF', 'You cannot ban or demote your own admin account');
    }

    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(body)) {
      if (v !== undefined) {
        vals.push(v);
        sets.push(`${k} = $${vals.length}`);
      }
    }
    if (sets.length === 0) {
      const cur = await pool.query(
        'SELECT id, email, username, display_name, avatar_url, role, is_banned, ban_reason, COALESCE(can_view_analytics_pii, false) AS can_view_analytics_pii, last_login_at, created_at FROM users WHERE id = $1',
        [targetId]
      );
      if (cur.rowCount === 0) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found');
      return ok(res, cur.rows[0]);
    }

    vals.push(targetId);
    const upd = await pool.query(
      `UPDATE users SET ${sets.join(', ')} WHERE id = $${vals.length}
       RETURNING id, email, username, display_name, avatar_url, role, is_banned, ban_reason, COALESCE(can_view_analytics_pii, false) AS can_view_analytics_pii, last_login_at, created_at`,
      vals
    );
    if (upd.rowCount === 0) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found');

    if (body.is_banned === true) {
      await pool.query('UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [targetId]);
    }
    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'user.update',
      entityType: 'user',
      entityId: targetId,
      details: body,
    });
    return ok(res, upd.rows[0]);
  })
);

router.get(
  '/audit',
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 30, maxLimit: 100 });
    const countRes = await pool.query('SELECT COUNT(*)::int AS total FROM audit_logs');
    const itemsRes = await pool.query(
      `SELECT al.id::text AS id, al.actor_user_id, al.action, al.entity_type, al.entity_id,
              al.details, al.created_at,
              u.username AS actor_username, u.display_name AS actor_display_name
       FROM audit_logs al
       LEFT JOIN users u ON u.id = al.actor_user_id
       ORDER BY al.id DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    return paginated(res, { items: itemsRes.rows, page, limit, total: countRes.rows[0].total });
  })
);

// =============================================================================
// COMMENTS MODERATION
// =============================================================================
router.get(
  '/comments',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 25, maxLimit: 100 });
    const where = ['c.deleted_at IS NULL'];
    const params = [];

    if (req.query.q && String(req.query.q).trim()) {
      params.push(String(req.query.q).trim());
      where.push(`c.body ILIKE '%' || $${params.length} || '%'`);
    }
    if (req.query.moderation_status) {
      const ms = String(req.query.moderation_status);
      if (!ENUMS.moderation_status.includes(ms)) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid moderation_status');
      }
      params.push(ms);
      where.push(`c.moderation_status = $${params.length}`);
    }
    if (req.query.anime_id) {
      params.push(assertUuid(req.query.anime_id, 'anime_id'));
      where.push(`c.anime_id = $${params.length}`);
    }
    if (req.query.user_id) {
      params.push(assertUuid(req.query.user_id, 'user_id'));
      where.push(`c.user_id = $${params.length}`);
    }

    const whereSql = where.join(' AND ');
    const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM comments c WHERE ${whereSql}`, params);
    const itemsRes = await pool.query(
      `SELECT c.id, c.anime_id, c.anime_id AS target_anime_id, c.episode_id, c.body,
              c.is_spoiler, c.moderation_status, c.created_at, c.updated_at,
              c.user_id, u.username, u.display_name,
              a.title AS anime_title,
              e.number AS episode_number, s.number AS season_number
       FROM comments c
       JOIN users u ON u.id = c.user_id
       JOIN anime a ON a.id = c.anime_id
       LEFT JOIN episodes e ON e.id = c.episode_id
       LEFT JOIN seasons s ON s.id = e.season_id
       WHERE ${whereSql}
       ORDER BY c.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );
    return paginated(res, { items: itemsRes.rows, page, limit, total: countRes.rows[0].total });
  })
);

router.get(
  '/comments/:id',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const id = assertUuid(req.params.id, 'id');
    const result = await pool.query(
      `SELECT c.id, c.anime_id, c.anime_id AS target_anime_id, c.episode_id, c.body,
              c.is_spoiler, c.moderation_status, c.deleted_at, c.delete_reason,
              c.created_at, c.updated_at,
              c.user_id, u.username, u.display_name,
              a.title AS anime_title, e.number AS episode_number, s.number AS season_number
       FROM comments c
       JOIN users u ON u.id = c.user_id
       JOIN anime a ON a.id = c.anime_id
       LEFT JOIN episodes e ON e.id = c.episode_id
       LEFT JOIN seasons s ON s.id = e.season_id
       WHERE c.id = $1`,
      [id]
    );
    if (result.rowCount === 0) throw new ApiError(404, 'COMMENT_NOT_FOUND', 'Comment not found');
    return ok(res, result.rows[0]);
  })
);

const patchCommentSchema = z.object({
  moderation_status: z.enum(ENUMS.moderation_status).optional(),
  is_spoiler: z.boolean().optional(),
});

router.patch(
  '/comments/:id',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const id = assertUuid(req.params.id, 'id');
    const body = parseBody(patchCommentSchema, req.body);
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(body)) {
      if (v !== undefined) {
        vals.push(v);
        sets.push(`${k} = $${vals.length}`);
      }
    }
    if (sets.length === 0) throw new ApiError(400, 'EMPTY_UPDATE', 'No fields provided');
    vals.push(id);
    const upd = await pool.query(
      `UPDATE comments SET ${sets.join(', ')} WHERE id = $${vals.length} AND deleted_at IS NULL
       RETURNING id, moderation_status, is_spoiler, updated_at`,
      vals
    );
    if (upd.rowCount === 0) throw new ApiError(404, 'COMMENT_NOT_FOUND', 'Comment not found');
    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'comment.moderate',
      entityType: 'comment',
      entityId: id,
      details: body,
    });
    return ok(res, upd.rows[0]);
  })
);

const deleteCommentSchema = z.object({
  reason: z.string().trim().min(1).max(2000),
});

router.delete(
  '/comments/:id',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const id = assertUuid(req.params.id, 'id');
    const body = parseBody(deleteCommentSchema, req.body);
    const upd = await pool.query(
      `UPDATE comments SET deleted_at = now(), deleted_by = $2, delete_reason = $3
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING id`,
      [id, req.user.id, body.reason]
    );
    if (upd.rowCount === 0) throw new ApiError(404, 'COMMENT_NOT_FOUND', 'Comment not found');
    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'comment.delete',
      entityType: 'comment',
      entityId: id,
      details: { reason: body.reason },
    });
    return ok(res, { deleted: true, id });
  })
);

// =============================================================================
// REPORTS QUEUE
// =============================================================================
router.get(
  '/reports',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const { page, limit, offset } = parsePagination(req.query, { defaultLimit: 25, maxLimit: 100 });
    const where = ['1=1'];
    const params = [];

    if (req.query.status) {
      const st = String(req.query.status);
      if (!ENUMS.report_status.includes(st)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid report status');
      params.push(st);
      where.push(`r.status = $${params.length}`);
    }

    const whereSql = where.join(' AND ');
    const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM reports r WHERE ${whereSql}`, params);
    const itemsRes = await pool.query(
      `SELECT r.id, r.user_id, r.anime_id, r.episode_id, r.comment_id, r.reason, r.description,
              r.status, r.resolution_note, r.resolved_by, r.resolved_at, r.created_at, r.updated_at,
              u.username, u.display_name,
              COALESCE(r.anime_id, e.anime_id, c.anime_id) AS target_anime_id,
              COALESCE(a1.title, a2.title, a3.title) AS anime_title,
              c.body AS comment_body, c.moderation_status AS comment_status
       FROM reports r
       JOIN users u ON u.id = r.user_id
       LEFT JOIN anime a1 ON a1.id = r.anime_id
       LEFT JOIN episodes e ON e.id = r.episode_id
       LEFT JOIN anime a2 ON a2.id = e.anime_id
       LEFT JOIN comments c ON c.id = r.comment_id
       LEFT JOIN anime a3 ON a3.id = c.anime_id
       WHERE ${whereSql}
       ORDER BY CASE r.status WHEN 'open' THEN 0 WHEN 'in_review' THEN 1 ELSE 2 END, r.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );
    return paginated(res, { items: itemsRes.rows, page, limit, total: countRes.rows[0].total });
  })
);

const patchReportSchema = z.object({
  status: z.enum(ENUMS.report_status),
  resolution_note: z.string().max(4000).nullable().optional(),
});

router.patch(
  '/reports/:id',
  ...requireStaff,
  asyncHandler(async (req, res) => {
    const id = assertUuid(req.params.id, 'id');
    const body = parseBody(patchReportSchema, req.body);
    const isResolved = body.status === 'resolved' || body.status === 'rejected';
    const upd = await pool.query(
      `UPDATE reports
       SET status = $2,
           resolution_note = COALESCE($3, resolution_note),
           resolved_by = CASE WHEN $4 THEN $5::uuid ELSE resolved_by END,
           resolved_at = CASE WHEN $4 THEN now() ELSE resolved_at END
       WHERE id = $1
       RETURNING *`,
      [id, body.status, body.resolution_note ?? null, isResolved, req.user.id]
    );
    if (upd.rowCount === 0) throw new ApiError(404, 'REPORT_NOT_FOUND', 'Report not found');
    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'report.update',
      entityType: 'report',
      entityId: id,
      details: body,
    });
    return ok(res, upd.rows[0]);
  })
);

export default router;

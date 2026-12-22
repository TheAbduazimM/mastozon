import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { pool, withTransaction } from '../db/pool.js';
import { optionalAuth, requireAuth } from '../middleware/auth.js';
import { ApiError, asyncHandler, ok, paginated } from '../middleware/errorHandler.js';
import {
  assertUuid,
  ENUMS,
  LANG_RE,
  nullableDateSchema,
  nullableUrlSchema,
  parseBody,
  parseBoolParam,
  parsePagination,
  USERNAME_RE,
} from '../middleware/validate.js';
import {
  buildTelegramOidcAuthorizeUrl,
  buildYandexAuthorizeUrl,
  exchangeYandexCode,
  generatePkcePair,
  verifyTelegramLoginPayload,
  verifyYandexAccessToken,
} from '../services/authProviders.js';
import { imageUpload, saveValidatedImage } from '../services/mediaService.js';
import { createChallenge, formatUserSelf, randomToken, setCsrfCookie } from '../services/tokenService.js';

const router = Router();

async function recomputeAnimeAggregates(client, animeId) {
  await client.query(
    `UPDATE anime a
     SET like_count = stats.like_count,
         saved_count = stats.saved_count,
         score_count = stats.score_count,
         average_score = stats.average_score
     FROM (
       SELECT
         COUNT(*) FILTER (WHERE is_liked)::int AS like_count,
         COUNT(*) FILTER (WHERE is_saved)::int AS saved_count,
         COUNT(score)::int AS score_count,
         ROUND(AVG(score)::numeric, 2) AS average_score
       FROM user_anime_lists
       WHERE anime_id = $1
     ) stats
     WHERE a.id = $1`,
    [animeId]
  );
}

// GET /api/v1/users/me
router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    return ok(res, formatUserSelf(req.user));
  })
);

// PATCH /api/v1/users/me
const patchMeSchema = z.object({
  username: z.string().regex(USERNAME_RE, 'Username must be 3-30 alphanumeric/underscore chars').optional(),
  display_name: z.string().trim().min(1).max(100).optional(),
  bio: z.string().trim().max(1000).nullable().optional(),
  avatar_url: nullableUrlSchema,
});

router.patch(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = parseBody(patchMeSchema, req.body);
    const sets = [];
    const vals = [];
    const add = (col, val) => {
      vals.push(val);
      sets.push(`${col} = $${vals.length}`);
    };

    if (body.username !== undefined) add('username', body.username);
    if (body.display_name !== undefined) add('display_name', body.display_name);
    if (body.bio !== undefined) add('bio', body.bio);
    if (body.avatar_url !== undefined) {
      add('avatar_url', body.avatar_url);
      add('avatar_is_default', !body.avatar_url);
    }

    if (sets.length === 0) {
      return ok(res, formatUserSelf(req.user));
    }

    const willBeComplete = Boolean(
      (body.username ?? req.user.username) && (body.display_name ?? req.user.display_name)
    );
    if (willBeComplete && !req.user.profile_complete) {
      sets.push('profile_complete = true', 'profile_completed_at = now()');
    }

    vals.push(req.user.id);
    const updated = await pool.query(
      `UPDATE users SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    return ok(res, formatUserSelf(updated.rows[0]));
  })
);

// POST /api/v1/users/me/telegram/link — Начать привязку Telegram (deep-link или виджет)
router.post(
  '/me/telegram/link',
  requireAuth,
  asyncHandler(async (req, res) => {
    // Support direct linking via Telegram Login Widget payload if supplied
    if (req.body && req.body.hash && req.body.id) {
      const tg = verifyTelegramLoginPayload(req.body);
      const conflict = await pool.query(
        'SELECT id FROM users WHERE telegram_id = $1 AND id <> $2',
        [tg.telegramId, req.user.id]
      );
      if (conflict.rowCount > 0) {
        throw new ApiError(409, 'TELEGRAM_ALREADY_LINKED', 'This Telegram account is already linked to another user');
      }
      const updated = await pool.query(
        `UPDATE users
         SET telegram_id = $1, telegram_username = $2, telegram_linked_at = now()
         WHERE id = $3
         RETURNING *`,
        [tg.telegramId, tg.telegramUsername, req.user.id]
      );
      return ok(res, {
        linked: true,
        telegram: formatUserSelf(updated.rows[0]).telegram,
      });
    }

    // Prefer Telegram OpenID Connect (oauth.telegram.org) when TELEGRAM_CLIENT_ID & SECRET are configured
    if (config.telegramClientId && config.telegramClientSecret) {
      const pkce = generatePkcePair();
      const returnTo = `${config.webPublicUrl}/accounts`;
      const challenge = await createChallenge({
        provider: `telegram_link:${req.user.id}`,
        returnTo,
        nonce: pkce.verifier,
      });
      setCsrfCookie(res, challenge.csrf_token);
      const authorizeUrl = buildTelegramOidcAuthorizeUrl({
        state: challenge.csrf_token,
        codeChallenge: pkce.challenge,
      });
      return ok(res, {
        mode: 'oidc',
        authorize_url: authorizeUrl,
        expires_at: challenge.expires_at,
      });
    }

    // Fallback: generate a bot start deep-link token (15 minutes TTL)
    const token = randomToken(24);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    await pool.query(
      `INSERT INTO telegram_link_tokens (token, user_id, expires_at) VALUES ($1, $2, $3)`,
      [token, req.user.id, expiresAt]
    );

    const botUsername = config.telegramBotUsername || 'mastozonbot';
    return ok(res, {
      mode: 'bot',
      token,
      bot_username: botUsername,
      deep_link: `https://t.me/${botUsername}?start=link_${token}`,
      expires_at: expiresAt.toISOString(),
    });
  })
);

// DELETE /api/v1/users/me/telegram/link — Отвязать Telegram
router.delete(
  '/me/telegram/link',
  requireAuth,
  asyncHandler(async (req, res) => {
    await pool.query(
      `UPDATE users
       SET telegram_id = NULL, telegram_username = NULL, telegram_linked_at = NULL
       WHERE id = $1`,
      [req.user.id]
    );
    return ok(res, { linked: false });
  })
);

// POST /api/v1/users/me/yandex/link — Начать привязку Яндекс ID (или привязать по code/access_token)
router.post(
  '/me/yandex/link',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (req.body && (req.body.access_token || req.body.code)) {
      const oauthToken = req.body.access_token || (await exchangeYandexCode(req.body.code));
      const ya = await verifyYandexAccessToken(oauthToken);
      const conflict = await pool.query(
        'SELECT id FROM users WHERE yandex_id = $1 AND id <> $2',
        [ya.providerId, req.user.id]
      );
      if (conflict.rowCount > 0) {
        throw new ApiError(409, 'YANDEX_ALREADY_LINKED', 'This Yandex account is already linked to another user');
      }
      await pool.query('UPDATE users SET yandex_id = $1 WHERE id = $2', [ya.providerId, req.user.id]);
      return ok(res, { linked: true, yandex: { linked: true, id: ya.providerId } });
    }

    const returnTo = `${config.webPublicUrl}/accounts`;
    const challenge = await createChallenge({ provider: `yandex_link:${req.user.id}`, returnTo });
    setCsrfCookie(res, challenge.csrf_token);
    const authorizeUrl = buildYandexAuthorizeUrl({ state: challenge.csrf_token });
    return ok(res, {
      authorize_url: authorizeUrl,
      expires_at: challenge.expires_at,
    });
  })
);

// DELETE /api/v1/users/me/yandex/link — Отвязать Яндекс ID
router.delete(
  '/me/yandex/link',
  requireAuth,
  asyncHandler(async (req, res) => {
    await pool.query('UPDATE users SET yandex_id = NULL WHERE id = $1', [req.user.id]);
    return ok(res, { linked: false });
  })
);

// POST /api/v1/users/me/avatar — Загрузить PNG/JPEG/WebP аватар
router.post(
  '/me/avatar',
  requireAuth,
  imageUpload.single('file'),
  asyncHandler(async (req, res) => {
    const saved = await saveValidatedImage(req.file, 'avatars');
    const updated = await pool.query(
      `UPDATE users SET avatar_url = $1, avatar_is_default = false WHERE id = $2 RETURNING *`,
      [saved.url, req.user.id]
    );
    return ok(res, {
      avatar_url: saved.url,
      user: formatUserSelf(updated.rows[0]),
    });
  })
);

// GET /api/v1/users/me/settings
router.get(
  '/me/settings',
  requireAuth,
  asyncHandler(async (req, res) => {
    await pool.query(
      `INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
      [req.user.id]
    );
    const result = await pool.query(
      `SELECT ui_language, theme, autoplay_next, skip_intro, preferred_quality,
              list_visibility, notify_new_episodes, updated_at
       FROM user_settings WHERE user_id = $1`,
      [req.user.id]
    );
    return ok(res, result.rows[0]);
  })
);

// PATCH /api/v1/users/me/settings
const settingsSchema = z.object({
  ui_language: z.string().regex(LANG_RE).optional(),
  theme: z.enum(ENUMS.theme).optional(),
  autoplay_next: z.boolean().optional(),
  skip_intro: z.boolean().optional(),
  preferred_quality: z.number().int().min(0).max(8640).optional(),
  list_visibility: z.enum(ENUMS.list_visibility).optional(),
  notify_new_episodes: z.boolean().optional(),
});

router.patch(
  '/me/settings',
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = parseBody(settingsSchema, req.body);
    await pool.query(
      `INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
      [req.user.id]
    );

    const sets = [];
    const vals = [];
    for (const key of [
      'ui_language',
      'theme',
      'autoplay_next',
      'skip_intro',
      'preferred_quality',
      'list_visibility',
      'notify_new_episodes',
    ]) {
      if (body[key] !== undefined) {
        vals.push(body[key]);
        sets.push(`${key} = $${vals.length}`);
      }
    }

    if (sets.length > 0) {
      vals.push(req.user.id);
      await pool.query(
        `UPDATE user_settings SET ${sets.join(', ')} WHERE user_id = $${vals.length}`,
        vals
      );
    }

    const result = await pool.query(
      `SELECT ui_language, theme, autoplay_next, skip_intro, preferred_quality,
              list_visibility, notify_new_episodes, updated_at
       FROM user_settings WHERE user_id = $1`,
      [req.user.id]
    );
    return ok(res, result.rows[0]);
  })
);

async function fetchUserAnimeList(userId, queryParams) {
  const { page, limit, offset } = parsePagination(queryParams);
  const where = ['ual.user_id = $1', "a.publication_status <> 'draft'"];
  const params = [userId];

  if (queryParams.status) {
    if (!ENUMS.user_anime_status.includes(queryParams.status)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid list status filter');
    }
    params.push(queryParams.status);
    where.push(`ual.status = $${params.length}`);
  }
  const saved = parseBoolParam(queryParams.saved);
  if (saved !== undefined) {
    params.push(saved);
    where.push(`ual.is_saved = $${params.length}`);
  }
  const liked = parseBoolParam(queryParams.liked);
  if (liked !== undefined) {
    params.push(liked);
    where.push(`ual.is_liked = $${params.length}`);
  }

  const whereSql = where.join(' AND ');
  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS total
     FROM user_anime_lists ual
     JOIN anime a ON a.id = ual.anime_id
     WHERE ${whereSql}`,
    params
  );

  const listRes = await pool.query(
    `SELECT ual.anime_id, ual.status, ual.is_saved, ual.is_liked, ual.score,
            ual.notes, ual.started_on, ual.completed_on, ual.updated_at,
            a.slug, a.title, a.title_original, a.poster_url, a.banner_url,
            a.format, a.release_year, a.release_status, a.dub_status, a.age_rating,
            a.average_score, a.like_count,
            COALESCE(ep.available_episode_count, 0)::int AS available_episode_count
     FROM user_anime_lists ual
     JOIN anime a ON a.id = ual.anime_id
     LEFT JOIN LATERAL (
       SELECT COUNT(*) AS available_episode_count
       FROM episodes e
       WHERE e.anime_id = a.id AND e.publication_status = 'published'
     ) ep ON true
     WHERE ${whereSql}
     ORDER BY ual.updated_at DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset]
  );

  return {
    items: listRes.rows,
    page,
    limit,
    total: countRes.rows[0].total,
  };
}

// GET /api/v1/users/me/anime
router.get(
  '/me/anime',
  requireAuth,
  asyncHandler(async (req, res) => {
    const result = await fetchUserAnimeList(req.user.id, req.query);
    return paginated(res, result);
  })
);

// PUT /api/v1/users/me/anime/:id
const userAnimePutSchema = z.object({
  status: z.enum(ENUMS.user_anime_status).nullable().optional(),
  is_saved: z.boolean().optional(),
  is_liked: z.boolean().optional(),
  score: z.number().int().min(1).max(10).nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
  started_on: nullableDateSchema,
  completed_on: nullableDateSchema,
});

router.put(
  '/me/anime/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    const body = parseBody(userAnimePutSchema, req.body);

    const entry = await withTransaction(async (client) => {
      const exists = await client.query('SELECT id FROM anime WHERE id = $1', [animeId]);
      if (exists.rowCount === 0) {
        throw new ApiError(404, 'ANIME_NOT_FOUND', 'Anime not found');
      }

      const curRes = await client.query(
        'SELECT * FROM user_anime_lists WHERE user_id = $1 AND anime_id = $2',
        [req.user.id, animeId]
      );
      const cur = curRes.rows[0] || {};

      const nextStatus = body.status !== undefined ? body.status : cur.status ?? null;
      const nextSaved = body.is_saved !== undefined ? body.is_saved : cur.is_saved ?? false;
      const nextLiked = body.is_liked !== undefined ? body.is_liked : cur.is_liked ?? false;
      const nextScore = body.score !== undefined ? body.score : cur.score ?? null;
      const nextNotes = body.notes !== undefined ? body.notes : cur.notes ?? null;
      const nextStarted = body.started_on !== undefined ? body.started_on : cur.started_on ?? null;
      const nextCompleted = body.completed_on !== undefined ? body.completed_on : cur.completed_on ?? null;

      const upsert = await client.query(
        `INSERT INTO user_anime_lists
           (user_id, anime_id, status, is_saved, is_liked, score, notes, started_on, completed_on)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (user_id, anime_id) DO UPDATE SET
           status = EXCLUDED.status,
           is_saved = EXCLUDED.is_saved,
           is_liked = EXCLUDED.is_liked,
           score = EXCLUDED.score,
           notes = EXCLUDED.notes,
           started_on = EXCLUDED.started_on,
           completed_on = EXCLUDED.completed_on
         RETURNING anime_id, status, is_saved, is_liked, score, notes, started_on, completed_on, updated_at`,
        [
          req.user.id,
          animeId,
          nextStatus,
          nextSaved,
          nextLiked,
          nextScore,
          nextNotes,
          nextStarted,
          nextCompleted,
        ]
      );

      await recomputeAnimeAggregates(client, animeId);
      const statsRes = await client.query(
        'SELECT like_count, saved_count, score_count, average_score FROM anime WHERE id = $1',
        [animeId]
      );

      return { ...upsert.rows[0], anime_stats: statsRes.rows[0] };
    });

    return ok(res, entry);
  })
);

// DELETE /api/v1/users/me/anime/:id — Удалить тайтл из списка; историю сохранить
router.delete(
  '/me/anime/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const animeId = assertUuid(req.params.id, 'id');
    await withTransaction(async (client) => {
      await client.query(
        'DELETE FROM user_anime_lists WHERE user_id = $1 AND anime_id = $2',
        [req.user.id, animeId]
      );
      await recomputeAnimeAggregates(client, animeId);
    });
    return ok(res, { removed: true, anime_id: animeId });
  })
);

// GET /api/v1/users/me/history — История по последнему просмотру каждой серии
router.get(
  '/me/history',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { page, limit, offset } = parsePagination(req.query);
    const countRes = await pool.query(
      'SELECT COUNT(*)::int AS total FROM watch_progress WHERE user_id = $1',
      [req.user.id]
    );
    const itemsRes = await pool.query(
      `SELECT wp.episode_id, wp.anime_id, wp.position_seconds, wp.duration_seconds,
              wp.completed, wp.watched_at,
              e.number AS episode_number, e.display_number, e.title AS episode_title,
              e.thumbnail_url, s.number AS season_number,
              a.slug AS anime_slug, a.title AS anime_title, a.poster_url AS anime_poster_url
       FROM watch_progress wp
       JOIN episodes e ON e.id = wp.episode_id
       JOIN seasons s ON s.id = e.season_id
       JOIN anime a ON a.id = wp.anime_id
       WHERE wp.user_id = $1
       ORDER BY wp.watched_at DESC
       LIMIT $2 OFFSET $3`,
      [req.user.id, limit, offset]
    );
    return paginated(res, {
      items: itemsRes.rows,
      page,
      limit,
      total: countRes.rows[0].total,
    });
  })
);

// GET /api/v1/users/me/progress/:id
router.get(
  '/me/progress/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    const result = await pool.query(
      `SELECT episode_id, anime_id, position_seconds, duration_seconds, completed, watched_at, updated_at
       FROM watch_progress
       WHERE user_id = $1 AND episode_id = $2`,
      [req.user.id, episodeId]
    );
    if (result.rowCount === 0) {
      return ok(res, {
        episode_id: episodeId,
        position_seconds: 0,
        duration_seconds: null,
        completed: false,
        watched_at: null,
      });
    }
    return ok(res, result.rows[0]);
  })
);

// PUT /api/v1/users/me/progress/:id
const progressSchema = z.object({
  position_seconds: z.number().int().min(0).max(86400),
  duration_seconds: z.number().int().min(1).max(86400).optional(),
  completed: z.boolean().optional(),
});

router.put(
  '/me/progress/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const episodeId = assertUuid(req.params.id, 'id');
    const body = parseBody(progressSchema, req.body);

    const epRes = await pool.query(
      'SELECT id, anime_id, duration_seconds FROM episodes WHERE id = $1',
      [episodeId]
    );
    if (epRes.rowCount === 0) {
      throw new ApiError(404, 'EPISODE_NOT_FOUND', 'Episode not found');
    }
    const ep = epRes.rows[0];
    const duration = body.duration_seconds ?? ep.duration_seconds ?? null;
    const isCompleted =
      body.completed !== undefined
        ? body.completed
        : Boolean(duration && body.position_seconds >= Math.floor(duration * 0.9));

    const saved = await pool.query(
      `INSERT INTO watch_progress (user_id, episode_id, anime_id, position_seconds, duration_seconds, completed, watched_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (user_id, episode_id) DO UPDATE SET
         position_seconds = EXCLUDED.position_seconds,
         duration_seconds = COALESCE(EXCLUDED.duration_seconds, watch_progress.duration_seconds),
         completed = CASE WHEN EXCLUDED.completed THEN true ELSE watch_progress.completed END,
         watched_at = now()
       RETURNING episode_id, anime_id, position_seconds, duration_seconds, completed, watched_at, updated_at`,
      [req.user.id, episodeId, ep.anime_id, body.position_seconds, duration, isCompleted]
    );
    return ok(res, saved.rows[0]);
  })
);

// GET /api/v1/users/me/sessions — Мои активные сессии без токенов
router.get(
  '/me/sessions',
  requireAuth,
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT id, user_agent, ip_address, created_at, last_used_at, expires_at
       FROM user_sessions
       WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
       ORDER BY last_used_at DESC`,
      [req.user.id]
    );
    return ok(
      res,
      result.rows.map((s) => ({
        ...s,
        is_current: s.id === req.sessionId,
      }))
    );
  })
);

// DELETE /api/v1/users/me/sessions/:id — Отозвать одну свою сессию
router.delete(
  '/me/sessions/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const sessionId = assertUuid(req.params.id, 'id');
    const result = await pool.query(
      `UPDATE user_sessions
       SET revoked_at = now()
       WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
       RETURNING id`,
      [sessionId, req.user.id]
    );
    if (result.rowCount === 0) {
      throw new ApiError(404, 'SESSION_NOT_FOUND', 'Active session not found');
    }
    return ok(res, { revoked: true, id: sessionId });
  })
);

// GET /api/v1/users/me/notifications
router.get(
  '/me/notifications',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { page, limit, offset } = parsePagination(req.query);
    const unread = parseBoolParam(req.query.unread);
    const where = ['user_id = $1'];
    const params = [req.user.id];
    if (unread !== undefined) {
      params.push(!unread);
      where.push(`is_read = $${params.length}`);
    }
    const whereSql = where.join(' AND ');

    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total FROM notifications WHERE ${whereSql}`,
      params
    );
    const listRes = await pool.query(
      `SELECT id, kind, title, body, link_url, payload, is_read, read_at, created_at
       FROM notifications
       WHERE ${whereSql}
       ORDER BY created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );
    return paginated(res, {
      items: listRes.rows,
      page,
      limit,
      total: countRes.rows[0].total,
    });
  })
);

// POST /api/v1/users/me/notifications/read-all
router.post(
  '/me/notifications/read-all',
  requireAuth,
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `UPDATE notifications SET is_read = true, read_at = now()
       WHERE user_id = $1 AND is_read = false`,
      [req.user.id]
    );
    return ok(res, { updated: result.rowCount });
  })
);

// POST /api/v1/users/me/notifications/:id/read
router.post(
  '/me/notifications/:id/read',
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = assertUuid(req.params.id, 'id');
    const result = await pool.query(
      `UPDATE notifications SET is_read = true, read_at = COALESCE(read_at, now())
       WHERE id = $1 AND user_id = $2
       RETURNING id, is_read, read_at`,
      [id, req.user.id]
    );
    if (result.rowCount === 0) {
      throw new ApiError(404, 'NOTIFICATION_NOT_FOUND', 'Notification not found');
    }
    return ok(res, result.rows[0]);
  })
);

// GET /api/v1/users/:username — Публичный профиль без email
router.get(
  '/:username',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const result = await pool.query(
      `SELECT u.id, u.username, u.display_name, u.bio, u.avatar_url, u.avatar_is_default,
              u.role, u.created_at,
              COALESCE(us.list_visibility, 'public') AS list_visibility
       FROM users u
       LEFT JOIN user_settings us ON us.user_id = u.id
       WHERE lower(u.username) = lower($1) AND u.is_banned = false`,
      [req.params.username]
    );
    if (result.rowCount === 0) {
      throw new ApiError(404, 'USER_NOT_FOUND', 'User not found');
    }
    return ok(res, result.rows[0]);
  })
);

// GET /api/v1/users/:username/anime — Публичный список, если владелец разрешил
router.get(
  '/:username/anime',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const userRes = await pool.query(
      `SELECT u.id, COALESCE(us.list_visibility, 'public') AS list_visibility
       FROM users u
       LEFT JOIN user_settings us ON us.user_id = u.id
       WHERE lower(u.username) = lower($1) AND u.is_banned = false`,
      [req.params.username]
    );
    if (userRes.rowCount === 0) {
      throw new ApiError(404, 'USER_NOT_FOUND', 'User not found');
    }
    const target = userRes.rows[0];
    const isOwner = req.user && req.user.id === target.id;
    if (target.list_visibility !== 'public' && !isOwner) {
      throw new ApiError(403, 'LIST_PRIVATE', 'This user list is private');
    }
    const result = await fetchUserAnimeList(target.id, req.query);
    return paginated(res, result);
  })
);

export default router;

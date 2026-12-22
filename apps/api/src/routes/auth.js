import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { requireAuth } from '../middleware/auth.js';
import { ApiError, asyncHandler, ok } from '../middleware/errorHandler.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { parseBody } from '../middleware/validate.js';
import { recordAuthLifecycleEvent } from '../services/analyticsService.js';
import {
  buildTelegramOidcAuthorizeUrl,
  buildYandexAuthorizeUrl,
  exchangeTelegramOidcCode,
  exchangeYandexCode,
  generatePkcePair,
  upsertProviderUser,
  verifyGoogleCredential,
  verifyTelegramLoginPayload,
  verifyTelegramOidcIdToken,
  verifyYandexAccessToken,
} from '../services/authProviders.js';
import {
  clearRefreshCookie,
  consumeChallenge,
  createChallenge,
  createSession,
  formatUserSelf,
  revokeSessionByRefresh,
  rotateSession,
  setCsrfCookie,
  setRefreshCookie,
} from '../services/tokenService.js';

const router = Router();
const authLimiter = rateLimit({ windowMs: 60_000, max: 30, keyPrefix: 'auth' });

function isAllowedReturnUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return config.corsOrigins.includes(parsed.origin);
  } catch {
    return false;
  }
}

// GET /api/v1/auth/challenge — Получить CSRF token и nonce для Google/Yandex/Telegram
router.get(
  '/challenge',
  authLimiter,
  asyncHandler(async (req, res) => {
    const challenge = await createChallenge({ provider: 'any' });
    setCsrfCookie(res, challenge.csrf_token);
    return ok(res, challenge);
  })
);

// POST /api/v1/auth/google — Войти через Google Identity Services
const googleSchema = z.object({
  credential: z.string().min(10).max(12000),
  csrf_token: z.string().min(8).max(200),
});

router.post(
  '/google',
  authLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(googleSchema, req.body);
    const challenge = await consumeChallenge(body.csrf_token, req.cookies?.[config.csrfCookieName]);
    const profile = await verifyGoogleCredential(body.credential, challenge.nonce);
    const user = await upsertProviderUser(profile);
    const session = await createSession(user.id, {
      userAgent: req.get('user-agent'),
      ipAddress: req.ip,
    });
    setRefreshCookie(res, session.refreshToken);
    recordAuthLifecycleEvent({
      req,
      userId: user.id,
      eventType: user.is_new_user ? 'registration' : 'login',
      provider: 'google',
    });
    return ok(res, {
      access_token: session.accessToken,
      token_type: 'Bearer',
      expires_in: session.expiresIn,
      user,
    });
  })
);

// GET /api/v1/auth/yandex/start — Начать OAuth-вход через Яндекс ID (редирект)
router.get(
  '/yandex/start',
  authLimiter,
  asyncHandler(async (req, res) => {
    const requestedReturn = typeof req.query.return_to === 'string' ? req.query.return_to : null;
    const returnTo = isAllowedReturnUrl(requestedReturn) ? requestedReturn : config.webPublicUrl;
    const challenge = await createChallenge({ provider: 'yandex', returnTo });
    setCsrfCookie(res, challenge.csrf_token);
    const url = buildYandexAuthorizeUrl({ state: challenge.csrf_token });
    return res.redirect(302, url);
  })
);

// GET /api/v1/auth/yandex/callback — Callback Яндекс ID OAuth 2.0
router.get(
  '/yandex/callback',
  authLimiter,
  asyncHandler(async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const errParam = typeof req.query.error === 'string' ? req.query.error : '';

    if (errParam) {
      const target = new URL(config.webPublicUrl);
      target.searchParams.set('auth_error', errParam);
      return res.redirect(302, target.toString());
    }

    const challenge = await consumeChallenge(state, req.cookies?.[config.csrfCookieName]);
    const oauthToken = await exchangeYandexCode(code);
    const profile = await verifyYandexAccessToken(oauthToken);

    // Handle linking Yandex ID to an existing authenticated account
    if (challenge.provider && challenge.provider.startsWith('yandex_link:')) {
      const targetUserId = challenge.provider.slice('yandex_link:'.length);
      const conflict = await pool.query(
        'SELECT id FROM users WHERE yandex_id = $1 AND id <> $2',
        [profile.providerId, targetUserId]
      );
      const dest = new URL(isAllowedReturnUrl(challenge.return_to) ? challenge.return_to : `${config.webPublicUrl}/accounts`);
      if (conflict.rowCount > 0) {
        dest.searchParams.set('link_error', 'yandex_already_linked');
        return res.redirect(302, dest.toString());
      }
      await pool.query('UPDATE users SET yandex_id = $1 WHERE id = $2', [profile.providerId, targetUserId]);
      dest.searchParams.set('linked', 'yandex');
      return res.redirect(302, dest.toString());
    }

    const user = await upsertProviderUser(profile);
    const session = await createSession(user.id, {
      userAgent: req.get('user-agent'),
      ipAddress: req.ip,
    });
    setRefreshCookie(res, session.refreshToken);
    recordAuthLifecycleEvent({
      req,
      userId: user.id,
      eventType: user.is_new_user ? 'registration' : 'login',
      provider: 'yandex',
    });

    const dest = new URL(isAllowedReturnUrl(challenge.return_to) ? challenge.return_to : config.webPublicUrl);
    dest.searchParams.set('auth_provider', 'yandex');
    return res.redirect(302, dest.toString());
  })
);

// POST /api/v1/auth/yandex — Войти через Яндекс ID (SPA/SDK обмен code или access_token)
const yandexPostSchema = z
  .object({
    code: z.string().min(2).max(2000).optional(),
    access_token: z.string().min(10).max(4000).optional(),
    csrf_token: z.string().min(8).max(200),
  })
  .refine((d) => Boolean(d.code || d.access_token), {
    message: 'Either code or access_token is required',
  });

router.post(
  '/yandex',
  authLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(yandexPostSchema, req.body);
    await consumeChallenge(body.csrf_token, req.cookies?.[config.csrfCookieName]);
    const oauthToken = body.access_token || (await exchangeYandexCode(body.code));
    const profile = await verifyYandexAccessToken(oauthToken);
    const user = await upsertProviderUser(profile);
    const session = await createSession(user.id, {
      userAgent: req.get('user-agent'),
      ipAddress: req.ip,
    });
    setRefreshCookie(res, session.refreshToken);
    recordAuthLifecycleEvent({
      req,
      userId: user.id,
      eventType: user.is_new_user ? 'registration' : 'login',
      provider: 'yandex',
    });
    return ok(res, {
      access_token: session.accessToken,
      token_type: 'Bearer',
      expires_in: session.expiresIn,
      user,
    });
  })
);

// GET /api/v1/auth/telegram/start — Начать вход/регистрацию через Telegram OpenID Connect (oauth.telegram.org)
router.get(
  '/telegram/start',
  authLimiter,
  asyncHandler(async (req, res) => {
    const requestedReturn = typeof req.query.return_to === 'string' ? req.query.return_to : null;
    const returnTo = isAllowedReturnUrl(requestedReturn) ? requestedReturn : config.webPublicUrl;
    const pkce = generatePkcePair();
    const challenge = await createChallenge({
      provider: 'telegram_oidc',
      returnTo,
      nonce: pkce.verifier,
    });
    setCsrfCookie(res, challenge.csrf_token);
    const url = buildTelegramOidcAuthorizeUrl({
      state: challenge.csrf_token,
      codeChallenge: pkce.challenge,
    });
    return res.redirect(302, url);
  })
);

// GET /api/v1/auth/telegram/callback — Callback Telegram OpenID Connect (oauth.telegram.org)
router.get(
  '/telegram/callback',
  authLimiter,
  asyncHandler(async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const errParam = typeof req.query.error === 'string' ? req.query.error : '';

    if (errParam) {
      const target = new URL(config.webPublicUrl);
      target.searchParams.set('auth_error', errParam);
      return res.redirect(302, target.toString());
    }

    const challenge = await consumeChallenge(state, req.cookies?.[config.csrfCookieName]);
    const idToken = await exchangeTelegramOidcCode({ code, codeVerifier: challenge.nonce });
    const profile = await verifyTelegramOidcIdToken(idToken);

    // Handle linking Telegram to an already signed-in user from /accounts
    if (challenge.provider && challenge.provider.startsWith('telegram_link:')) {
      const targetUserId = challenge.provider.slice('telegram_link:'.length);
      const conflict = await pool.query(
        'SELECT id FROM users WHERE telegram_id = $1 AND id <> $2',
        [profile.telegramId, targetUserId]
      );
      const dest = new URL(
        isAllowedReturnUrl(challenge.return_to) ? challenge.return_to : `${config.webPublicUrl}/accounts`
      );
      if (conflict.rowCount > 0) {
        dest.searchParams.set('link_error', 'telegram_already_linked');
        return res.redirect(302, dest.toString());
      }
      await pool.query(
        `UPDATE users
         SET telegram_id = $1, telegram_username = $2, telegram_linked_at = now()
         WHERE id = $3`,
        [profile.telegramId, profile.telegramUsername, targetUserId]
      );
      dest.searchParams.set('linked', 'telegram');
      return res.redirect(302, dest.toString());
    }

    const user = await upsertProviderUser(profile);
    const session = await createSession(user.id, {
      userAgent: req.get('user-agent'),
      ipAddress: req.ip,
    });
    setRefreshCookie(res, session.refreshToken);
    recordAuthLifecycleEvent({
      req,
      userId: user.id,
      eventType: user.is_new_user ? 'registration' : 'login',
      provider: 'telegram',
    });

    const dest = new URL(isAllowedReturnUrl(challenge.return_to) ? challenge.return_to : config.webPublicUrl);
    dest.searchParams.set('auth_provider', 'telegram');
    return res.redirect(302, dest.toString());
  })
);

// POST /api/v1/auth/telegram — Войти через Telegram Login Widget
const telegramSchema = z.object({
  id: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]),
  first_name: z.string().max(200).optional(),
  last_name: z.string().max(200).optional(),
  username: z.string().max(100).optional(),
  photo_url: z.string().max(2000).optional(),
  auth_date: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]),
  hash: z.string().min(32).max(128),
  csrf_token: z.string().min(8).max(200).optional(),
});

router.post(
  '/telegram',
  authLimiter,
  asyncHandler(async (req, res) => {
    const body = parseBody(telegramSchema, req.body);
    if (body.csrf_token) {
      await consumeChallenge(body.csrf_token, req.cookies?.[config.csrfCookieName]);
    }
    const profile = verifyTelegramLoginPayload(body);
    const user = await upsertProviderUser(profile);
    const session = await createSession(user.id, {
      userAgent: req.get('user-agent'),
      ipAddress: req.ip,
    });
    setRefreshCookie(res, session.refreshToken);
    recordAuthLifecycleEvent({
      req,
      userId: user.id,
      eventType: user.is_new_user ? 'registration' : 'login',
      provider: 'telegram',
    });
    return ok(res, {
      access_token: session.accessToken,
      token_type: 'Bearer',
      expires_in: session.expiresIn,
      user,
    });
  })
);

// POST /api/v1/auth/dev — Optional local dev sign-in (only when ENABLE_DEV_LOGIN=true)
const devLoginSchema = z.object({
  email: z.string().email().optional(),
  role: z.enum(['user', 'moderator', 'admin']).optional(),
});

router.post(
  '/dev',
  authLimiter,
  asyncHandler(async (req, res) => {
    if (!config.enableDevLogin) {
      throw new ApiError(404, 'NOT_FOUND', 'Dev login is disabled');
    }
    const body = parseBody(devLoginSchema, req.body);
    const email = (body.email || 'admin@mastazon.ru').toLowerCase();
    const role = body.role || (email === 'admin@mastazon.ru' ? 'admin' : 'user');

    let userRes = await pool.query('SELECT * FROM users WHERE lower(email) = lower($1)', [email]);
    let row = userRes.rows[0];
    let isNewDevUser = false;
    if (!row) {
      isNewDevUser = true;
      const uname = email.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 24) || 'devuser';
      const ins = await pool.query(
        `INSERT INTO users (email, username, display_name, role, can_view_analytics_pii, profile_complete, profile_completed_at, last_login_at)
         VALUES ($1, $2, $3, $4, $5, true, now(), now())
         RETURNING *`,
        [email, uname, uname, role, role === 'admin']
      );
      row = ins.rows[0];
      await pool.query(
        `INSERT INTO user_settings (user_id, ui_language, theme) VALUES ($1, 'ru', 'dark') ON CONFLICT DO NOTHING`,
        [row.id]
      );
    } else {
      await pool.query('UPDATE users SET last_login_at = now() WHERE id = $1', [row.id]);
    }

    if (row.is_banned) {
      throw new ApiError(403, 'USER_BANNED', row.ban_reason || 'Account is suspended');
    }

    const session = await createSession(row.id, {
      userAgent: req.get('user-agent'),
      ipAddress: req.ip,
    });
    setRefreshCookie(res, session.refreshToken);
    recordAuthLifecycleEvent({
      req,
      userId: row.id,
      eventType: isNewDevUser ? 'registration' : 'login',
      provider: 'dev',
    });
    return ok(res, {
      access_token: session.accessToken,
      token_type: 'Bearer',
      expires_in: session.expiresIn,
      user: { ...formatUserSelf(row), is_new_user: isNewDevUser },
    });
  })
);

// POST /api/v1/auth/refresh — Обновить access token через HttpOnly refresh cookie
router.post(
  '/refresh',
  authLimiter,
  asyncHandler(async (req, res) => {
    const rawRefresh = req.cookies?.[config.refreshCookieName];
    const rotated = await rotateSession(rawRefresh, {
      userAgent: req.get('user-agent'),
      ipAddress: req.ip,
    });
    setRefreshCookie(res, rotated.refreshToken);
    return ok(res, {
      access_token: rotated.accessToken,
      token_type: 'Bearer',
      expires_in: rotated.expiresIn,
      user: rotated.user,
    });
  })
);

// POST /api/v1/auth/logout — Выйти из текущей сессии
router.post(
  '/logout',
  asyncHandler(async (req, res) => {
    const rawRefresh = req.cookies?.[config.refreshCookieName];
    await revokeSessionByRefresh(rawRefresh);
    clearRefreshCookie(res);
    recordAuthLifecycleEvent({ req, userId: null, eventType: 'logout' });
    return ok(res, { logged_out: true });
  })
);

// POST /api/v1/auth/logout-all — Завершить все свои сессии
router.post(
  '/logout-all',
  requireAuth,
  asyncHandler(async (req, res) => {
    const resDb = await pool.query(
      `UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
      [req.user.id]
    );
    clearRefreshCookie(res);
    return ok(res, { revoked_sessions: resDb.rowCount });
  })
);

export default router;

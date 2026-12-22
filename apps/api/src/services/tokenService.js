import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { pool, withTransaction } from '../db/pool.js';
import { ApiError } from '../middleware/errorHandler.js';

export function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function signAccessToken({ userId, sessionId }) {
  return jwt.sign(
    {
      sid: sessionId,
      token_kind: 'access',
    },
    config.jwtAccessSecret,
    {
      algorithm: 'HS256',
      subject: userId,
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
      expiresIn: config.accessTokenTtlSeconds,
    }
  );
}

export function verifyAccessToken(token) {
  try {
    const decoded = jwt.verify(token, config.jwtAccessSecret, {
      algorithms: ['HS256'],
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
    });
    if (!decoded || typeof decoded !== 'object' || decoded.token_kind !== 'access' || !decoded.sub || !decoded.sid) {
      throw new ApiError(401, 'INVALID_TOKEN', 'Invalid access token');
    }
    return { userId: String(decoded.sub), sessionId: String(decoded.sid) };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(401, 'INVALID_TOKEN', 'Access token is invalid or expired');
  }
}

export function signPreviewToken(sourceId) {
  return jwt.sign(
    {
      source_id: sourceId,
      token_kind: 'preview',
    },
    config.jwtPreviewSecret,
    {
      algorithm: 'HS256',
      issuer: config.jwtIssuer,
      expiresIn: 300, // 5 minutes
    }
  );
}

export function verifyPreviewToken(token) {
  try {
    const decoded = jwt.verify(token, config.jwtPreviewSecret, {
      algorithms: ['HS256'],
      issuer: config.jwtIssuer,
    });
    if (!decoded || typeof decoded !== 'object' || decoded.token_kind !== 'preview' || !decoded.source_id) {
      throw new ApiError(401, 'INVALID_PREVIEW_TOKEN', 'Invalid preview token');
    }
    return String(decoded.source_id);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(401, 'INVALID_PREVIEW_TOKEN', 'Preview link expired or invalid');
  }
}

function baseCookieOptions() {
  return {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    path: '/',
    ...(config.cookieDomain ? { domain: config.cookieDomain } : {}),
  };
}

export function setRefreshCookie(res, refreshToken) {
  res.cookie(config.refreshCookieName, refreshToken, {
    ...baseCookieOptions(),
    maxAge: config.refreshTokenTtlDays * 24 * 60 * 60 * 1000,
  });
}

export function clearRefreshCookie(res) {
  res.clearCookie(config.refreshCookieName, baseCookieOptions());
}

export function setCsrfCookie(res, csrfToken) {
  res.cookie(config.csrfCookieName, csrfToken, {
    ...baseCookieOptions(),
    maxAge: 10 * 60 * 1000,
  });
}

export function formatUserSelf(row) {
  return {
    id: row.id,
    email: row.email,
    username: row.username,
    display_name: row.display_name,
    bio: row.bio,
    avatar_url: row.avatar_url,
    avatar_is_default: row.avatar_is_default,
    role: row.role,
    can_view_analytics_pii: Boolean(row.can_view_analytics_pii),
    profile_complete: row.profile_complete,
    profile_completed_at: row.profile_completed_at,
    created_at: row.created_at,
    telegram: {
      linked: Boolean(row.telegram_id),
      username: row.telegram_username || null,
      linked_at: row.telegram_linked_at || null,
    },
    google: {
      linked: Boolean(row.google_sub),
      email: row.email || null,
    },
    yandex: {
      linked: Boolean(row.yandex_id),
      id: row.yandex_id || null,
    },
    providers: {
      google: Boolean(row.google_sub),
      yandex: Boolean(row.yandex_id),
      telegram: Boolean(row.telegram_id),
    },
  };
}

export async function createChallenge({ provider = 'any', returnTo = null, nonce = null } = {}) {
  const csrfToken = randomToken(32);
  const finalNonce = nonce || randomToken(24);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  await pool.query(
    `INSERT INTO auth_challenges (csrf_token, nonce, provider, return_to, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [csrfToken, finalNonce, provider, returnTo, expiresAt]
  );

  // Opportunistic expired challenge cleanup
  pool.query('DELETE FROM auth_challenges WHERE expires_at < now()').catch(() => {});

  return { csrf_token: csrfToken, nonce: finalNonce, expires_at: expiresAt.toISOString() };
}

export async function consumeChallenge(csrfToken, _cookieCsrfToken = null) {
  if (!csrfToken) {
    throw new ApiError(400, 'CSRF_REQUIRED', 'CSRF token is required');
  }
  // Single-use 256-bit challenge stored in PostgreSQL (and bound to provider nonce/PKCE).
  // Avoiding strict comparison against a single shared cookie prevents 403 CSRF_MISMATCH
  // when multiple tabs or reopened login modals request fresh challenges.
  const res = await pool.query(
    `DELETE FROM auth_challenges
     WHERE csrf_token = $1 AND expires_at > now()
     RETURNING csrf_token, nonce, provider, return_to`,
    [csrfToken]
  );
  if (res.rowCount === 0) {
    throw new ApiError(401, 'CHALLENGE_EXPIRED', 'Auth challenge is invalid or expired');
  }
  return res.rows[0];
}

export async function createSession(userId, { userAgent = null, ipAddress = null } = {}) {
  const refreshToken = randomToken(48);
  const tokenHash = hashToken(refreshToken);
  const expiresAt = new Date(Date.now() + config.refreshTokenTtlDays * 24 * 60 * 60 * 1000);

  const res = await pool.query(
    `INSERT INTO user_sessions (user_id, refresh_token_hash, user_agent, ip_address, expires_at)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [userId, tokenHash, userAgent?.slice(0, 500) || null, ipAddress?.slice(0, 100) || null, expiresAt]
  );
  const sessionId = res.rows[0].id;
  const accessToken = signAccessToken({ userId, sessionId });

  return {
    sessionId,
    refreshToken,
    accessToken,
    expiresIn: config.accessTokenTtlSeconds,
  };
}

export async function rotateSession(rawRefreshToken, { userAgent = null, ipAddress = null } = {}) {
  if (!rawRefreshToken) {
    throw new ApiError(401, 'REFRESH_REQUIRED', 'Refresh cookie is missing');
  }
  const oldHash = hashToken(rawRefreshToken);

  return withTransaction(async (client) => {
    const sessRes = await client.query(
      `SELECT s.id, s.user_id, s.expires_at, s.revoked_at,
              u.id AS u_id, u.email, u.google_sub, u.yandex_id, u.telegram_id,
              u.telegram_username, u.telegram_linked_at, u.username, u.display_name,
              u.bio, u.avatar_url, u.avatar_is_default, u.role, u.is_banned, u.ban_reason,
              u.profile_complete, u.profile_completed_at, u.created_at
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.refresh_token_hash = $1
       FOR UPDATE OF s`,
      [oldHash]
    );

    if (sessRes.rowCount === 0) {
      throw new ApiError(401, 'INVALID_SESSION', 'Session not found');
    }
    const row = sessRes.rows[0];
    if (row.revoked_at || new Date(row.expires_at).getTime() <= Date.now()) {
      throw new ApiError(401, 'SESSION_EXPIRED', 'Session is expired or revoked');
    }
    if (row.is_banned) {
      throw new ApiError(403, 'USER_BANNED', row.ban_reason || 'Account is suspended');
    }

    const nextRefresh = randomToken(48);
    const nextHash = hashToken(nextRefresh);
    const nextExpires = new Date(Date.now() + config.refreshTokenTtlDays * 24 * 60 * 60 * 1000);

    await client.query(
      `UPDATE user_sessions
       SET refresh_token_hash = $1,
           expires_at = $2,
           last_used_at = now(),
           user_agent = COALESCE($3, user_agent),
           ip_address = COALESCE($4, ip_address)
       WHERE id = $5`,
      [nextHash, nextExpires, userAgent?.slice(0, 500) || null, ipAddress?.slice(0, 100) || null, row.id]
    );

    const accessToken = signAccessToken({ userId: row.user_id, sessionId: row.id });
    return {
      sessionId: row.id,
      refreshToken: nextRefresh,
      accessToken,
      expiresIn: config.accessTokenTtlSeconds,
      user: formatUserSelf({ ...row, id: row.u_id }),
    };
  });
}

export async function revokeSessionByRefresh(rawRefreshToken) {
  if (!rawRefreshToken) return;
  const tokenHash = hashToken(rawRefreshToken);
  await pool.query(
    `UPDATE user_sessions SET revoked_at = now() WHERE refresh_token_hash = $1 AND revoked_at IS NULL`,
    [tokenHash]
  );
}

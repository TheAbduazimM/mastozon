import { pool } from '../db/pool.js';
import { verifyAccessToken } from '../services/tokenService.js';
import { ApiError } from './errorHandler.js';

export function authenticate({ optional = false } = {}) {
  return async function authMiddleware(req, _res, next) {
    const authHeader = req.headers.authorization || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      if (optional) return next();
      return next(new ApiError(401, 'UNAUTHORIZED', 'Authorization Bearer token required'));
    }

    try {
      const { userId, sessionId } = verifyAccessToken(match[1].trim());
      const res = await pool.query(
        `SELECT u.id, u.email, u.google_sub, u.yandex_id, u.telegram_id,
                u.telegram_username, u.telegram_linked_at, u.username, u.display_name,
                u.bio, u.avatar_url, u.avatar_is_default, u.role, u.is_banned, u.ban_reason,
                u.profile_complete, u.profile_completed_at, u.created_at,
                COALESCE(u.can_view_analytics_pii, false) AS can_view_analytics_pii,
                s.id AS session_id, s.revoked_at, s.expires_at
         FROM users u
         LEFT JOIN user_sessions s ON s.id = $2 AND s.user_id = u.id
         WHERE u.id = $1`,
        [userId, sessionId]
      );

      if (res.rowCount === 0) {
        return next(new ApiError(401, 'UNAUTHORIZED', 'User not found'));
      }
      const user = res.rows[0];
      if (!user.session_id || user.revoked_at || new Date(user.expires_at).getTime() <= Date.now()) {
        return next(new ApiError(401, 'SESSION_REVOKED', 'Session is expired or revoked'));
      }
      if (user.is_banned) {
        return next(new ApiError(403, 'USER_BANNED', user.ban_reason || 'Account is suspended'));
      }

      req.user = user;
      req.sessionId = sessionId;
      return next();
    } catch (err) {
      if (optional) return next();
      return next(err);
    }
  };
}

export const requireAuth = authenticate({ optional: false });
export const optionalAuth = authenticate({ optional: true });

export function requireRole(...allowedRoles) {
  return function roleMiddleware(req, _res, next) {
    if (!req.user) {
      return next(new ApiError(401, 'UNAUTHORIZED', 'Authentication required'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(new ApiError(403, 'FORBIDDEN', 'Insufficient permissions'));
    }
    return next();
  };
}

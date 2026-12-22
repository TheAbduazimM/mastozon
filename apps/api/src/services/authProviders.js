import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import { config } from '../config.js';
import { withTransaction } from '../db/pool.js';
import { ApiError } from '../middleware/errorHandler.js';
import { formatUserSelf } from './tokenService.js';

let googleClient = null;
function getGoogleClient() {
  if (!googleClient) {
    googleClient = new OAuth2Client(config.googleClientId || undefined);
  }
  return googleClient;
}

// =============================================================================
// 1. GOOGLE IDENTITY SERVICES
// =============================================================================
export async function verifyGoogleCredential(credential, expectedNonce = null) {
  if (!config.googleClientId) {
    throw new ApiError(503, 'GOOGLE_NOT_CONFIGURED', 'Google sign-in is not configured on this server');
  }
  try {
    const ticket = await getGoogleClient().verifyIdToken({
      idToken: credential,
      audience: config.googleClientId,
    });
    const payload = ticket.getPayload();
    if (!payload || !payload.sub) {
      throw new ApiError(401, 'GOOGLE_INVALID', 'Invalid Google credential');
    }
    if (expectedNonce && payload.nonce && payload.nonce !== expectedNonce) {
      throw new ApiError(401, 'NONCE_MISMATCH', 'Google token nonce mismatch');
    }
    return {
      provider: 'google',
      providerId: String(payload.sub),
      email: payload.email ? String(payload.email).toLowerCase() : null,
      emailVerified: Boolean(payload.email_verified),
      displayName: payload.name || payload.given_name || (payload.email ? payload.email.split('@')[0] : 'User'),
      avatarUrl: payload.picture || null,
      usernameHint: payload.email ? payload.email.split('@')[0] : null,
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(401, 'GOOGLE_VERIFICATION_FAILED', 'Failed to verify Google ID token');
  }
}

// =============================================================================
// 2. YANDEX ID (OAuth 2.0)
// =============================================================================
export function buildYandexAuthorizeUrl({ state }) {
  if (!config.yandexClientId) {
    throw new ApiError(503, 'YANDEX_NOT_CONFIGURED', 'Yandex ID is not configured on this server');
  }
  const url = new URL('https://oauth.yandex.ru/authorize');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.yandexClientId);
  url.searchParams.set('redirect_uri', config.yandexRedirectUri);
  url.searchParams.set('state', state);
  return url.toString();
}

export async function exchangeYandexCode(code) {
  if (!config.yandexClientId || !config.yandexClientSecret) {
    throw new ApiError(503, 'YANDEX_NOT_CONFIGURED', 'Yandex ID is not configured on this server');
  }
  const basic = Buffer.from(`${config.yandexClientId}:${config.yandexClientSecret}`).toString('base64');
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: String(code),
    redirect_uri: config.yandexRedirectUri,
  });

  const resp = await fetch('https://oauth.yandex.ru/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });

  if (!resp.ok) {
    throw new ApiError(401, 'YANDEX_EXCHANGE_FAILED', 'Failed to exchange Yandex authorization code');
  }
  const json = await resp.json();
  if (!json.access_token) {
    throw new ApiError(401, 'YANDEX_EXCHANGE_FAILED', 'Yandex did not return an access token');
  }
  return json.access_token;
}

export async function verifyYandexAccessToken(oauthAccessToken) {
  const resp = await fetch('https://login.yandex.ru/info?format=json', {
    headers: { Authorization: `OAuth ${oauthAccessToken}` },
  });
  if (!resp.ok) {
    throw new ApiError(401, 'YANDEX_PROFILE_FAILED', 'Failed to verify Yandex OAuth token');
  }
  const info = await resp.json();
  if (!info || !info.id) {
    throw new ApiError(401, 'YANDEX_INVALID', 'Invalid Yandex profile response');
  }

  const avatarUrl =
    info.default_avatar_id && !info.is_avatar_empty
      ? `https://avatars.yandex.net/get-yapic/${info.default_avatar_id}/islands-200`
      : null;

  return {
    provider: 'yandex',
    providerId: String(info.id),
    email: info.default_email ? String(info.default_email).toLowerCase() : null,
    emailVerified: Boolean(info.default_email),
    displayName: info.display_name || info.real_name || info.login || 'Yandex User',
    avatarUrl,
    usernameHint: info.login || (info.default_email ? info.default_email.split('@')[0] : null),
  };
}

// =============================================================================
// 3. TELEGRAM LOGIN WIDGET (HMAC-SHA256 verification)
// =============================================================================
export function verifyTelegramLoginPayload(payload, botTokenOverride = null) {
  const botToken = botTokenOverride || config.telegramBotToken;
  if (!botToken) {
    throw new ApiError(503, 'TELEGRAM_NOT_CONFIGURED', 'Telegram sign-in is not configured on this server');
  }
  if (!payload || typeof payload !== 'object' || !payload.id || !payload.hash || !payload.auth_date) {
    throw new ApiError(400, 'TELEGRAM_INVALID_PAYLOAD', 'Incomplete Telegram authentication payload');
  }

  const authDate = Number(payload.auth_date);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || Math.abs(nowSec - authDate) > 86400) {
    throw new ApiError(401, 'TELEGRAM_AUTH_EXPIRED', 'Telegram authentication data has expired');
  }

  const fields = ['auth_date', 'first_name', 'id', 'last_name', 'photo_url', 'username'];
  const dataCheckString = fields
    .filter((k) => payload[k] !== undefined && payload[k] !== null && payload[k] !== '')
    .sort()
    .map((k) => `${k}=${payload[k]}`)
    .join('\n');

  const secretKey = crypto.createHash('sha256').update(botToken).digest();
  const computedHex = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  const receivedHex = String(payload.hash).toLowerCase();
  if (computedHex.length !== receivedHex.length) {
    throw new ApiError(401, 'TELEGRAM_BAD_SIGNATURE', 'Invalid Telegram signature');
  }
  const valid = crypto.timingSafeEqual(
    Buffer.from(computedHex, 'hex'),
    Buffer.from(receivedHex, 'hex')
  );
  if (!valid) {
    throw new ApiError(401, 'TELEGRAM_BAD_SIGNATURE', 'Invalid Telegram signature');
  }

  const fullName = [payload.first_name, payload.last_name].filter(Boolean).join(' ').trim();
  return {
    provider: 'telegram',
    providerId: String(payload.id),
    telegramId: BigInt(payload.id).toString(),
    telegramUsername: payload.username ? String(payload.username).replace(/^@/, '') : null,
    email: null,
    emailVerified: false,
    displayName: fullName || payload.username || `tg_${payload.id}`,
    avatarUrl: payload.photo_url || null,
    usernameHint: payload.username || `tg_${payload.id}`,
  };
}

// =============================================================================
// 3B. TELEGRAM OPENID CONNECT (oauth.telegram.org — PKCE S256 + JWKS)
// =============================================================================
let cachedTelegramJwks = { keys: [], fetchedAt: 0 };

export function generatePkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function buildTelegramOidcAuthorizeUrl({ state, codeChallenge }) {
  if (!config.telegramClientId || !config.telegramClientSecret) {
    throw new ApiError(503, 'TELEGRAM_OIDC_NOT_CONFIGURED', 'Telegram OpenID Connect is not configured on this server');
  }
  const url = new URL('https://oauth.telegram.org/auth');
  url.searchParams.set('client_id', config.telegramClientId);
  url.searchParams.set('redirect_uri', config.telegramRedirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid profile');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export async function exchangeTelegramOidcCode({ code, codeVerifier }) {
  if (!config.telegramClientId || !config.telegramClientSecret) {
    throw new ApiError(503, 'TELEGRAM_OIDC_NOT_CONFIGURED', 'Telegram OpenID Connect is not configured on this server');
  }
  const basic = Buffer.from(`${config.telegramClientId}:${config.telegramClientSecret}`).toString('base64');
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: String(code),
    redirect_uri: config.telegramRedirectUri,
    client_id: config.telegramClientId,
    code_verifier: String(codeVerifier),
  });

  const resp = await fetch('https://oauth.telegram.org/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });

  if (!resp.ok) {
    throw new ApiError(401, 'TELEGRAM_OIDC_EXCHANGE_FAILED', 'Failed to exchange Telegram OIDC authorization code');
  }
  const json = await resp.json();
  if (!json.id_token) {
    throw new ApiError(401, 'TELEGRAM_OIDC_NO_ID_TOKEN', 'Telegram OIDC did not return an id_token');
  }
  return json.id_token;
}

async function fetchTelegramJwks(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedTelegramJwks.keys.length > 0 && now - cachedTelegramJwks.fetchedAt < 3600_000) {
    return cachedTelegramJwks.keys;
  }
  const resp = await fetch('https://oauth.telegram.org/.well-known/jwks.json');
  if (!resp.ok) {
    throw new ApiError(502, 'TELEGRAM_JWKS_ERROR', 'Failed to fetch Telegram OIDC JWKS');
  }
  const json = await resp.json();
  const keys = Array.isArray(json.keys) ? json.keys : [];
  cachedTelegramJwks = { keys, fetchedAt: now };
  return keys;
}

export async function verifyTelegramOidcIdToken(idToken) {
  const decodedHeader = jwt.decode(idToken, { complete: true });
  if (!decodedHeader || typeof decodedHeader !== 'object' || !decodedHeader.header) {
    throw new ApiError(401, 'TELEGRAM_ID_TOKEN_INVALID', 'Malformed Telegram id_token');
  }

  const kid = decodedHeader.header.kid;
  let keys = await fetchTelegramJwks(false);
  let jwk = kid ? keys.find((k) => k.kid === kid) : keys[0];
  if (!jwk) {
    keys = await fetchTelegramJwks(true);
    jwk = kid ? keys.find((k) => k.kid === kid) : keys[0];
  }
  if (!jwk) {
    throw new ApiError(401, 'TELEGRAM_JWKS_KEY_NOT_FOUND', 'Matching Telegram signing key not found');
  }

  const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  let claims;
  try {
    claims = jwt.verify(idToken, publicKey, {
      issuer: 'https://oauth.telegram.org',
      audience: config.telegramClientId,
    });
  } catch {
    throw new ApiError(401, 'TELEGRAM_ID_TOKEN_VERIFICATION_FAILED', 'Invalid or expired Telegram id_token');
  }

  const rawId = claims.id ?? claims.sub;
  if (!rawId || !/^\d+$/.test(String(rawId))) {
    throw new ApiError(401, 'TELEGRAM_OIDC_INVALID_CLAIMS', 'Telegram id_token missing numeric user id');
  }

  const tgUsername = claims.preferred_username ? String(claims.preferred_username).replace(/^@/, '') : null;
  const displayName = claims.name || tgUsername || `tg_${rawId}`;

  return {
    provider: 'telegram',
    providerId: String(rawId),
    telegramId: BigInt(rawId).toString(),
    telegramUsername: tgUsername,
    email: null,
    emailVerified: false,
    displayName,
    avatarUrl: claims.picture || null,
    usernameHint: tgUsername || `tg_${rawId}`,
  };
}

// =============================================================================
// 4. UNIFIED USER UPSERT (LINKS BY PROVIDER ID OR VERIFIED EMAIL)
// =============================================================================
function sanitizeUsernameBase(hint) {
  const cleaned = String(hint || 'user')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 22);
  return cleaned.length >= 3 ? cleaned : `user_${cleaned || 'mz'}`;
}

async function generateUniqueUsername(client, hint) {
  const base = sanitizeUsernameBase(hint);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate =
      attempt === 0
        ? base
        : `${base.slice(0, 22)}_${crypto.randomBytes(2).toString('hex')}`;
    const exists = await client.query(
      'SELECT 1 FROM users WHERE lower(username) = lower($1)',
      [candidate]
    );
    if (exists.rowCount === 0) return candidate;
  }
  return `user_${crypto.randomBytes(5).toString('hex')}`;
}

export async function upsertProviderUser(profile) {
  return withTransaction(async (client) => {
    let existing = null;

    if (profile.provider === 'google') {
      const r = await client.query('SELECT * FROM users WHERE google_sub = $1', [profile.providerId]);
      existing = r.rows[0] || null;
    } else if (profile.provider === 'yandex') {
      const r = await client.query('SELECT * FROM users WHERE yandex_id = $1', [profile.providerId]);
      existing = r.rows[0] || null;
    } else if (profile.provider === 'telegram') {
      const r = await client.query('SELECT * FROM users WHERE telegram_id = $1', [profile.telegramId]);
      existing = r.rows[0] || null;
    }

    // Fallback link by verified email across Google & Yandex
    if (!existing && profile.email && profile.emailVerified) {
      const r = await client.query('SELECT * FROM users WHERE lower(email) = lower($1)', [profile.email]);
      existing = r.rows[0] || null;
    }

    if (existing) {
      if (existing.is_banned) {
        throw new ApiError(403, 'USER_BANNED', existing.ban_reason || 'Account is suspended');
      }

      const updates = ['last_login_at = now()'];
      const vals = [];
      const push = (col, val) => {
        vals.push(val);
        updates.push(`${col} = $${vals.length}`);
      };

      if (profile.provider === 'google' && !existing.google_sub) push('google_sub', profile.providerId);
      if (profile.provider === 'yandex' && !existing.yandex_id) push('yandex_id', profile.providerId);
      if (profile.provider === 'telegram') {
        if (!existing.telegram_id) {
          push('telegram_id', profile.telegramId);
          updates.push('telegram_linked_at = now()');
        }
        if (profile.telegramUsername) push('telegram_username', profile.telegramUsername);
      }
      if (!existing.avatar_url && profile.avatarUrl) {
        push('avatar_url', profile.avatarUrl);
        push('avatar_is_default', false);
      }
      if (!existing.display_name && profile.displayName) {
        push('display_name', profile.displayName);
      }

      vals.push(existing.id);
      const updated = await client.query(
        `UPDATE users SET ${updates.join(', ')} WHERE id = $${vals.length} RETURNING *`,
        vals
      );
      return { ...formatUserSelf(updated.rows[0]), is_new_user: false };
    }

    const username = await generateUniqueUsername(client, profile.usernameHint || profile.displayName);

    // Promote very first user in a fresh DB to admin automatically if no admin exists
    const adminCheck = await client.query("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1");
    const role = adminCheck.rowCount === 0 ? 'admin' : 'user';

    const inserted = await client.query(
      `INSERT INTO users (
         email, google_sub, yandex_id, telegram_id, telegram_username, telegram_linked_at,
         username, display_name, avatar_url, avatar_is_default, role,
         profile_complete, last_login_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, false, now())
       RETURNING *`,
      [
        profile.email || null,
        profile.provider === 'google' ? profile.providerId : null,
        profile.provider === 'yandex' ? profile.providerId : null,
        profile.provider === 'telegram' ? profile.telegramId : null,
        profile.provider === 'telegram' ? profile.telegramUsername : null,
        profile.provider === 'telegram' ? new Date() : null,
        username,
        profile.displayName || username,
        profile.avatarUrl || null,
        !profile.avatarUrl,
        role,
      ]
    );

    const newUser = inserted.rows[0];
    await client.query(
      `INSERT INTO user_settings (user_id, ui_language, theme)
       VALUES ($1, 'ru', 'dark')
       ON CONFLICT (user_id) DO NOTHING`,
      [newUser.id]
    );

    return { ...formatUserSelf(newUser), is_new_user: true };
  });
}

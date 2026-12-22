import crypto from 'node:crypto';
import { config } from '../config.js';
import { pool, withTransaction } from '../db/pool.js';

export const ANALYTICS_EVENT_TYPES = [
  'page_view',
  'session_start',
  'session_end',
  'page_leave',
  'registration',
  'login',
  'logout',
  'return_visit',
  'profile_view',
  'anime_view',
  'episode_view',
  'actor_view',
  'trailer_view',
  'video_start',
  'video_pause',
  'video_resume',
  'video_seek',
  'video_progress',
  'video_25_percent',
  'video_50_percent',
  'video_75_percent',
  'video_90_percent',
  'video_complete',
];

export const VIDEO_EVENT_TYPES = new Set([
  'video_start',
  'video_pause',
  'video_resume',
  'video_seek',
  'video_progress',
  'video_25_percent',
  'video_50_percent',
  'video_75_percent',
  'video_90_percent',
  'video_complete',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Simple bounded TTL cache for admin reports
const reportCache = new Map();

export function invalidateAnalyticsCache() {
  reportCache.clear();
}

function getCachedReport(key) {
  if (config.analyticsReportCacheMs <= 0) return null;
  const entry = reportCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    reportCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCachedReport(key, value) {
  if (config.analyticsReportCacheMs <= 0) return;
  if (reportCache.size > 120) {
    const oldestKey = reportCache.keys().next().value;
    if (oldestKey) reportCache.delete(oldestKey);
  }
  reportCache.set(key, { value, expiresAt: Date.now() + config.analyticsReportCacheMs });
}

// =============================================================================
// USER-AGENT & TRAFFIC SOURCE PARSING (PRIVACY-SAFE, NO FINGERPRINTING)
// =============================================================================
export function parseUserAgent(uaRaw) {
  const ua = String(uaRaw || '');
  let deviceType = 'desktop';
  if (/smart-?tv|googletv|appletv|hbbtv|tizen|web0s/i.test(ua)) deviceType = 'tv';
  else if (/ipad|tablet|playbook|silk|(android(?!.*mobile))/i.test(ua)) deviceType = 'tablet';
  else if (/mobile|iphone|ipod|android|blackberry|iemobile|opera mini/i.test(ua)) deviceType = 'mobile';

  let browser = 'Other';
  if (/yabrowser/i.test(ua)) browser = 'Yandex Browser';
  else if (/edg\//i.test(ua)) browser = 'Edge';
  else if (/opr\/|opera/i.test(ua)) browser = 'Opera';
  else if (/samsungbrowser/i.test(ua)) browser = 'Samsung Internet';
  else if (/firefox|fxios/i.test(ua)) browser = 'Firefox';
  else if (/telegram/i.test(ua)) browser = 'Telegram WebView';
  else if (/chrome|crios/i.test(ua)) browser = 'Chrome';
  else if (/safari/i.test(ua)) browser = 'Safari';

  let os = 'Other';
  if (/windows/i.test(ua)) os = 'Windows';
  else if (/iphone|ipad|ipod/i.test(ua)) os = 'iOS';
  else if (/android/i.test(ua)) os = 'Android';
  else if (/mac os x|macintosh/i.test(ua)) os = 'macOS';
  else if (/linux/i.test(ua)) os = 'Linux';

  return { deviceType, browser, os };
}

export function extractReferrerHost(referrerUrl) {
  if (!referrerUrl || typeof referrerUrl !== 'string') return null;
  try {
    const u = new URL(referrerUrl);
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

export function isOwnSiteHost(host) {
  if (!host) return false;
  const h = host.toLowerCase().replace(/^www\./, '');
  return (
    h === 'mastozon.by' ||
    h === 'web.mastozon.by' ||
    h === 'admin.mastozon.by' ||
    h === 'mastazon.ru' ||
    h === 'web.mastazon.ru' ||
    h === 'localhost' ||
    h === '127.0.0.1'
  );
}

export function classifyTrafficSource({ referrerUrl, utmSource, utmMedium, shortLinkCode }) {
  const refHost = extractReferrerHost(referrerUrl);
  const src = String(utmSource || '').trim().toLowerCase();
  const med = String(utmMedium || '').trim().toLowerCase();

  // Priority 1: l.mastozon.by or links.mastozon.by short-link attribution
  if (
    shortLinkCode ||
    refHost === 'l.mastozon.by' ||
    refHost === 'links.mastozon.by' ||
    src === 'shortlink' ||
    src === 'l.mastozon.by'
  ) {
    return { trafficSource: 'shortlink', referrerHost: refHost || 'l.mastozon.by' };
  }

  // Priority 2: Explicit UTM source classification
  if (src) {
    if (/^(tg|telegram|t\.me)/.test(src)) return { trafficSource: 'telegram', referrerHost: refHost };
    if (/^(yt|youtube)/.test(src)) return { trafficSource: 'youtube', referrerHost: refHost };
    if (/^google/.test(src)) return { trafficSource: 'google', referrerHost: refHost };
    if (/^(yandex|bing|duckduckgo|search|yahoo|mail\.ru)/.test(src) || med === 'organic') {
      return { trafficSource: 'search', referrerHost: refHost };
    }
    if (/^(ig|instagram|vk|tiktok|twitter|x|discord|fb|facebook)/.test(src) || med === 'social') {
      return { trafficSource: 'social', referrerHost: refHost };
    }
    return { trafficSource: 'referral', referrerHost: refHost || src };
  }

  // Priority 3: Referrer host classification
  if (!refHost || isOwnSiteHost(refHost)) {
    return { trafficSource: 'direct', referrerHost: null };
  }
  if (refHost === 't.me' || refHost.endsWith('.t.me') || refHost.includes('telegram.')) {
    return { trafficSource: 'telegram', referrerHost: refHost };
  }
  if (refHost === 'youtu.be' || refHost === 'youtube.com' || refHost.endsWith('.youtube.com')) {
    return { trafficSource: 'youtube', referrerHost: refHost };
  }
  if (refHost === 'google.com' || refHost.startsWith('google.') || refHost.includes('.google.')) {
    return { trafficSource: 'google', referrerHost: refHost };
  }
  if (
    refHost.includes('yandex.') ||
    refHost.includes('bing.com') ||
    refHost.includes('duckduckgo.com') ||
    refHost.includes('search.yahoo.') ||
    refHost.includes('go.mail.ru')
  ) {
    return { trafficSource: 'search', referrerHost: refHost };
  }
  if (
    refHost.includes('instagram.com') ||
    refHost.includes('vk.com') ||
    refHost.includes('tiktok.com') ||
    refHost === 'x.com' ||
    refHost.includes('twitter.com') ||
    refHost.includes('discord.')
  ) {
    return { trafficSource: 'social', referrerHost: refHost };
  }

  return { trafficSource: 'referral', referrerHost: refHost };
}

export function extractCountryCode(req, geoAllowed) {
  if (!geoAllowed) return null;
  const raw =
    req.headers['cf-ipcountry'] ||
    req.headers['x-country-code'] ||
    req.headers['x-geo-country'] ||
    req.headers['x-vercel-ip-country'] ||
    '';
  const cc = String(raw).trim().toUpperCase();
  return /^[A-Z]{2}$/.test(cc) && cc !== 'XX' && cc !== 'T1' ? cc : null;
}

export function setVisitorCookie(res, visitorKey) {
  res.cookie(config.analyticsVisitorCookieName, visitorKey, {
    httpOnly: false,
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite,
    domain: config.cookieDomain,
    path: '/',
    maxAge: 365 * 24 * 60 * 60 * 1000,
  });
}

export function generateVisitorKey() {
  return `mzv_${crypto.randomBytes(16).toString('hex')}`;
}

export function generateSessionKey() {
  return `mzs_${crypto.randomBytes(12).toString('hex')}`;
}

function sanitizePath(p) {
  const s = String(p || '/').trim();
  if (!s) return '/';
  return s.slice(0, 500);
}

function sanitizeShortText(v, max = 240) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

// =============================================================================
// CONSENT MANAGEMENT & DATA DELETION / ANONYMIZATION
// =============================================================================
export async function getConsentState({ visitorKey, userId }) {
  if (visitorKey) {
    const res = await pool.query(
      `SELECT ac.analytics_allowed, ac.link_history_allowed, ac.geo_allowed, ac.policy_version, ac.updated_at
       FROM analytics_consent ac
       JOIN analytics_visitors av ON av.id = ac.visitor_id
       WHERE av.visitor_key = $1
       LIMIT 1`,
      [visitorKey]
    );
    if (res.rowCount > 0) return { decided: true, ...res.rows[0] };
  }
  if (userId) {
    const res = await pool.query(
      `SELECT analytics_allowed, link_history_allowed, geo_allowed, policy_version, updated_at
       FROM analytics_consent
       WHERE user_id = $1
       ORDER BY updated_at DESC
       LIMIT 1`,
      [userId]
    );
    if (res.rowCount > 0) return { decided: true, ...res.rows[0] };
  }
  return {
    decided: false,
    analytics_allowed: false,
    link_history_allowed: false,
    geo_allowed: false,
    policy_version: '1.0',
  };
}

export async function saveConsentState({ visitorKey, userId, analyticsAllowed, linkHistoryAllowed, geoAllowed, policyVersion = '1.0' }) {
  const key = visitorKey || generateVisitorKey();
  const result = await withTransaction(async (client) => {
    const vRes = await client.query(
      `INSERT INTO analytics_visitors (visitor_key, user_id, visit_count)
       VALUES ($1, $2, 0)
       ON CONFLICT (visitor_key) DO UPDATE
         SET last_seen_at = now(),
             user_id = COALESCE(analytics_visitors.user_id, EXCLUDED.user_id)
       RETURNING id, visitor_key`,
      [key, userId && linkHistoryAllowed ? userId : null]
    );
    const visitorId = vRes.rows[0].id;

    const cRes = await client.query(
      `INSERT INTO analytics_consent (visitor_id, user_id, analytics_allowed, link_history_allowed, geo_allowed, policy_version)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (visitor_id) WHERE visitor_id IS NOT NULL DO UPDATE
         SET user_id = COALESCE(EXCLUDED.user_id, analytics_consent.user_id),
             analytics_allowed = EXCLUDED.analytics_allowed,
             link_history_allowed = EXCLUDED.link_history_allowed,
             geo_allowed = EXCLUDED.geo_allowed,
             policy_version = EXCLUDED.policy_version,
             updated_at = now()
       RETURNING analytics_allowed, link_history_allowed, geo_allowed, policy_version, updated_at`,
      [visitorId, userId || null, Boolean(analyticsAllowed), Boolean(linkHistoryAllowed), Boolean(geoAllowed), policyVersion]
    );

    // If user granted link_history_allowed while authenticated, link their prior anonymous activity now
    if (userId && analyticsAllowed && linkHistoryAllowed) {
      await linkVisitorToUserTx(client, visitorId, userId);
    }

    return { visitorKey: key, decided: true, ...cRes.rows[0] };
  });

  return result;
}

export async function anonymizeUserAnalytics(userId) {
  const summary = await withTransaction(async (client) => {
    const ev = await client.query('UPDATE analytics_events SET user_id = NULL WHERE user_id = $1', [userId]);
    const pv = await client.query('UPDATE analytics_page_views SET user_id = NULL WHERE user_id = $1', [userId]);
    const ve = await client.query('UPDATE analytics_video_events SET user_id = NULL WHERE user_id = $1', [userId]);
    const se = await client.query(
      'UPDATE analytics_sessions SET user_id = NULL, is_authenticated = false WHERE user_id = $1',
      [userId]
    );
    const vi = await client.query(
      'UPDATE analytics_visitors SET user_id = NULL, is_anonymized = true, country_code = NULL WHERE user_id = $1',
      [userId]
    );
    await client.query(
      `UPDATE analytics_consent
       SET analytics_allowed = false, link_history_allowed = false, geo_allowed = false, updated_at = now()
       WHERE user_id = $1`,
      [userId]
    );
    return {
      visitors_anonymized: vi.rowCount,
      sessions_anonymized: se.rowCount,
      events_anonymized: ev.rowCount,
      page_views_anonymized: pv.rowCount,
      video_events_anonymized: ve.rowCount,
    };
  });
  invalidateAnalyticsCache();
  return summary;
}

// =============================================================================
// VISITOR-TO-USER LINKING & AUTH LIFECYCLE
// =============================================================================
async function linkVisitorToUserTx(client, visitorId, userId) {
  await client.query(
    'UPDATE analytics_visitors SET user_id = $2 WHERE id = $1 AND (user_id IS NULL OR user_id = $2)',
    [visitorId, userId]
  );
  await client.query(
    `UPDATE analytics_sessions
     SET user_id = $2, is_authenticated = true
     WHERE visitor_id = $1 AND user_id IS NULL`,
    [visitorId, userId]
  );
  await client.query(
    'UPDATE analytics_events SET user_id = $2 WHERE visitor_id = $1 AND user_id IS NULL',
    [visitorId, userId]
  );
  await client.query(
    'UPDATE analytics_page_views SET user_id = $2 WHERE visitor_id = $1 AND user_id IS NULL',
    [visitorId, userId]
  );
  await client.query(
    'UPDATE analytics_video_events SET user_id = $2 WHERE visitor_id = $1 AND user_id IS NULL',
    [visitorId, userId]
  );
}

export async function recordAuthLifecycleEvent({ req, userId, eventType, provider = null }) {
  try {
    const rawVisitorKey = req?.cookies?.[config.analyticsVisitorCookieName];
    const visitorKey =
      rawVisitorKey && rawVisitorKey.length >= 16 && rawVisitorKey.length <= 128
        ? rawVisitorKey
        : generateVisitorKey();
    const { deviceType, browser, os } = parseUserAgent(req?.get?.('user-agent'));

    await withTransaction(async (client) => {
      // Find or create visitor
      let vRes = await client.query('SELECT * FROM analytics_visitors WHERE visitor_key = $1', [visitorKey]);
      let visitor = vRes.rows[0];
      if (!visitor) {
        const ins = await client.query(
          `INSERT INTO analytics_visitors (visitor_key, user_id, visit_count)
           VALUES ($1, $2, 1)
           RETURNING *`,
          [visitorKey, eventType === 'logout' ? null : userId]
        );
        visitor = ins.rows[0];
      }

      // Check consent for linking anonymous history
      const cRes = await client.query(
        'SELECT analytics_allowed, link_history_allowed FROM analytics_consent WHERE visitor_id = $1 LIMIT 1',
        [visitor.id]
      );
      const consent = cRes.rows[0];
      // If user explicitly opted out of analytics, skip tracking except strict registration counter if needed
      if (consent && consent.analytics_allowed === false) {
        return;
      }

      const canLinkHistory = !consent || consent.link_history_allowed !== false;
      if ((eventType === 'registration' || eventType === 'login') && userId && canLinkHistory) {
        await linkVisitorToUserTx(client, visitor.id, userId);
      }

      // Find latest active session for this visitor or create one
      const timeoutMin = config.analyticsSessionTimeoutMinutes;
      let sRes = await client.query(
        `SELECT * FROM analytics_sessions
         WHERE visitor_id = $1
           AND ended_at IS NULL
           AND last_activity_at >= now() - ($2 || ' minutes')::interval
         ORDER BY last_activity_at DESC
         LIMIT 1`,
        [visitor.id, String(timeoutMin)]
      );
      let session = sRes.rows[0];
      if (!session) {
        const insS = await client.query(
          `INSERT INTO analytics_sessions (
             session_key, visitor_id, user_id, is_returning, is_authenticated,
             device_type, browser, os
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING *`,
          [
            generateSessionKey(),
            visitor.id,
            eventType === 'logout' ? null : userId,
            visitor.visit_count > 1,
            Boolean(userId && eventType !== 'logout'),
            deviceType,
            browser,
            os,
          ]
        );
        session = insS.rows[0];
      } else if (eventType === 'registration' || eventType === 'login') {
        await client.query(
          `UPDATE analytics_sessions
           SET user_id = $2, is_authenticated = true, last_activity_at = now()
           WHERE id = $1`,
          [session.id, userId]
        );
      }

      const eventUid = `srv_${eventType}_${crypto.randomBytes(10).toString('hex')}`;
      await client.query(
        `INSERT INTO analytics_events (
           event_uid, visitor_id, session_id, user_id, event_type, path,
           entity_type, entity_id, device_type, traffic_source, meta
         )
         VALUES ($1, $2, $3, $4, $5, '/', 'user', $6, $7, $8, $9::jsonb)
         ON CONFLICT (event_uid) DO NOTHING`,
        [
          eventUid,
          visitor.id,
          session.id,
          userId || null,
          eventType,
          userId || null,
          deviceType,
          session.traffic_source || 'direct',
          JSON.stringify(provider ? { provider } : {}),
        ]
      );

      // On logout, close current session so a subsequent account switch starts fresh
      if (eventType === 'logout') {
        await client.query(
          `UPDATE analytics_sessions
           SET ended_at = now(),
               duration_seconds = GREATEST(duration_seconds, EXTRACT(EPOCH FROM (now() - started_at))::int)
           WHERE id = $1`,
          [session.id]
        );
      }
    });
  } catch (err) {
    // Analytics must NEVER break auth flows
    console.error('[analytics] recordAuthLifecycleEvent failed:', err.message);
  }
}

// =============================================================================
// BATCH EVENT INGESTION (DEDUPLICATED, TRANSACTIONAL, SERVER-DERIVED USER_ID)
// =============================================================================
export async function ingestEventsBatch({ req, visitorKey, sessionKey, attribution = {}, events = [] }) {
  const effectiveVisitorKey =
    visitorKey && visitorKey.length >= 16 && visitorKey.length <= 128
      ? visitorKey
      : generateVisitorKey();
  const effectiveSessionKey =
    sessionKey && sessionKey.length >= 12 && sessionKey.length <= 128
      ? sessionKey
      : generateSessionKey();

  // SECURITY: Always derive userId strictly from verified JWT middleware, never from client payload
  const serverUserId = req.user?.id || null;
  const { deviceType, browser, os } = parseUserAgent(req.get('user-agent'));

  const utmSource = sanitizeShortText(attribution.utm_source, 120);
  const utmMedium = sanitizeShortText(attribution.utm_medium, 120);
  const utmCampaign = sanitizeShortText(attribution.utm_campaign, 160);
  const utmContent = sanitizeShortText(attribution.utm_content, 160);
  const utmTerm = sanitizeShortText(attribution.utm_term, 160);
  const shortLinkCode = sanitizeShortText(attribution.short_link_code, 80);
  const shortLinkTarget = sanitizeShortText(attribution.short_link_target, 300);
  const referrerUrl = sanitizeShortText(attribution.referrer, 600);

  const { trafficSource, referrerHost } = classifyTrafficSource({
    referrerUrl,
    utmSource,
    utmMedium,
    shortLinkCode,
  });

  const outcome = await withTransaction(async (client) => {
    // 1. Lookup or create visitor
    let vRes = await client.query('SELECT * FROM analytics_visitors WHERE visitor_key = $1', [effectiveVisitorKey]);
    let visitor = vRes.rows[0];
    let isBrandNewVisitor = false;

    if (!visitor) {
      isBrandNewVisitor = true;
      const ins = await client.query(
        `INSERT INTO analytics_visitors (
           visitor_key, user_id, visit_count, first_source, first_referrer,
           first_utm_source, first_utm_medium, first_utm_campaign, first_utm_content, first_utm_term,
           first_short_link_code
         )
         VALUES ($1, $2, 0, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          effectiveVisitorKey,
          serverUserId,
          trafficSource,
          referrerHost,
          utmSource,
          utmMedium,
          utmCampaign,
          utmContent,
          utmTerm,
          shortLinkCode,
        ]
      );
      visitor = ins.rows[0];
    }

    // 2. Check consent preferences
    const cRes = await client.query(
      'SELECT analytics_allowed, link_history_allowed, geo_allowed FROM analytics_consent WHERE visitor_id = $1 LIMIT 1',
      [visitor.id]
    );
    const consent = cRes.rows[0];
    if (consent && consent.analytics_allowed === false) {
      return { accepted: 0, deduplicated: 0, opted_out: true, visitorKey: effectiveVisitorKey, sessionKey: effectiveSessionKey };
    }

    const geoAllowed = Boolean(consent?.geo_allowed);
    const linkHistoryAllowed = !consent || consent.link_history_allowed !== false;
    const countryCode = extractCountryCode(req, geoAllowed);

    if (countryCode && !visitor.country_code) {
      await client.query('UPDATE analytics_visitors SET country_code = $2 WHERE id = $1', [visitor.id, countryCode]);
    }
    if (serverUserId && !visitor.user_id && linkHistoryAllowed) {
      await linkVisitorToUserTx(client, visitor.id, serverUserId);
      visitor.user_id = serverUserId;
    }

    // 3. Resolve or create session (respecting configurable inactivity timeout)
    const timeoutMin = config.analyticsSessionTimeoutMinutes;
    let sRes = await client.query(
      'SELECT * FROM analytics_sessions WHERE session_key = $1',
      [effectiveSessionKey]
    );
    let session = sRes.rows[0];
    let createdNewSession = false;

    const sessionExpired =
      session &&
      (session.ended_at !== null ||
        Date.now() - new Date(session.last_activity_at).getTime() > timeoutMin * 60 * 1000);

    // If session belongs to a different authenticated user (account switch), rotate session
    const userSwitched =
      session && serverUserId && session.user_id && session.user_id !== serverUserId;

    let finalSessionKey = effectiveSessionKey;
    if (!session || sessionExpired || userSwitched) {
      if (session && !session.ended_at) {
        await client.query(
          `UPDATE analytics_sessions
           SET ended_at = last_activity_at,
               duration_seconds = GREATEST(duration_seconds, EXTRACT(EPOCH FROM (last_activity_at - started_at))::int)
           WHERE id = $1`,
          [session.id]
        );
      }
      if (sessionExpired || userSwitched) {
        finalSessionKey = generateSessionKey();
      }
      const isReturning = !isBrandNewVisitor && visitor.visit_count >= 1;
      const firstPath = sanitizePath(events[0]?.path || '/');
      const insS = await client.query(
        `INSERT INTO analytics_sessions (
           session_key, visitor_id, user_id, is_returning, is_authenticated,
           entry_path, exit_path, referrer_url, referrer_host, traffic_source,
           utm_source, utm_medium, utm_campaign, utm_content, utm_term,
           short_link_code, short_link_target, device_type, browser, os, country_code
         )
         VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
         RETURNING *`,
        [
          finalSessionKey,
          visitor.id,
          serverUserId,
          isReturning,
          Boolean(serverUserId),
          firstPath,
          referrerUrl,
          referrerHost,
          trafficSource,
          utmSource,
          utmMedium,
          utmCampaign,
          utmContent,
          utmTerm,
          shortLinkCode,
          shortLinkTarget,
          deviceType,
          browser,
          os,
          countryCode,
        ]
      );
      session = insS.rows[0];
      createdNewSession = true;

      await client.query(
        'UPDATE analytics_visitors SET visit_count = visit_count + 1, last_seen_at = now() WHERE id = $1',
        [visitor.id]
      );
    } else if (serverUserId && !session.user_id) {
      await client.query(
        'UPDATE analytics_sessions SET user_id = $2, is_authenticated = true WHERE id = $1',
        [session.id, serverUserId]
      );
      session.user_id = serverUserId;
    }

    // 4. Insert events with strict deduplication
    let accepted = 0;
    let deduplicated = 0;
    let sessionPageViewDelta = 0;
    let latestPath = session.exit_path || session.entry_path;
    let markSessionEnded = false;

    for (const ev of events) {
      const evUid = String(ev.event_uid || '').trim();
      const evType = ev.event_type;
      const evPath = sanitizePath(ev.path || '/');
      const evTime = ev.occurred_at ? new Date(ev.occurred_at) : new Date();
      const safeTime = Number.isNaN(evTime.getTime()) ? new Date() : evTime;
      const entityType = sanitizeShortText(ev.entity_type, 40);
      const entityId = sanitizeShortText(ev.entity_id, 160);
      const entityLabel = sanitizeShortText(ev.entity_label, 240);
      const meta = ev.meta && typeof ev.meta === 'object' ? ev.meta : {};

      const insEv = await client.query(
        `INSERT INTO analytics_events (
           event_uid, visitor_id, session_id, user_id, event_type, path,
           entity_type, entity_id, entity_label, device_type, traffic_source, meta, occurred_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)
         ON CONFLICT (event_uid) DO NOTHING
         RETURNING id`,
        [
          evUid,
          visitor.id,
          session.id,
          serverUserId,
          evType,
          evPath,
          entityType,
          entityId,
          entityLabel,
          deviceType,
          session.traffic_source || trafficSource,
          JSON.stringify(meta),
          safeTime,
        ]
      );

      if (insEv.rowCount === 0) {
        deduplicated += 1;
        continue;
      }

      accepted += 1;
      latestPath = evPath;

      // Page / content view normalization
      if (
        evType === 'page_view' ||
        evType === 'anime_view' ||
        evType === 'episode_view' ||
        evType === 'actor_view' ||
        evType === 'profile_view' ||
        evType === 'trailer_view'
      ) {
        const contentTypeMap = {
          page_view: 'page',
          anime_view: 'anime',
          episode_view: 'episode',
          actor_view: 'actor',
          profile_view: 'profile',
          trailer_view: 'trailer',
        };
        const contentType = contentTypeMap[evType] || 'page';
        await client.query(
          `INSERT INTO analytics_page_views (
             event_uid, visitor_id, session_id, user_id, path, page_title,
             content_type, content_id, content_title, referrer_host,
             traffic_source, utm_source, utm_campaign, occurred_at
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           ON CONFLICT (event_uid) DO NOTHING`,
          [
            evUid,
            visitor.id,
            session.id,
            serverUserId,
            evPath,
            sanitizeShortText(ev.page_title, 240),
            contentType,
            entityId,
            entityLabel || sanitizeShortText(ev.page_title, 240),
            session.referrer_host,
            session.traffic_source || trafficSource,
            session.utm_source,
            session.utm_campaign,
            safeTime,
          ]
        );
        if (evType === 'page_view') {
          sessionPageViewDelta += 1;
        }
      }

      // Page leave updates duration on the latest page_view in this session for that path
      if (evType === 'page_leave') {
        const dur = Math.min(14400, Math.max(0, Math.round(Number(ev.duration_seconds ?? meta.duration_seconds ?? 0) || 0)));
        if (dur > 0) {
          await client.query(
            `UPDATE analytics_page_views
             SET duration_seconds = GREATEST(duration_seconds, $3)
             WHERE id = (
               SELECT id FROM analytics_page_views
               WHERE session_id = $1 AND path = $2 AND content_type = 'page'
               ORDER BY occurred_at DESC
               LIMIT 1
             )`,
            [session.id, evPath, dur]
          );
        }
      }

      // Video player telemetry
      if (VIDEO_EVENT_TYPES.has(evType) && ev.video_id) {
        const videoId = sanitizeShortText(ev.video_id, 160);
        const playbackId = sanitizeShortText(ev.playback_id, 128) || `pb_${evUid}`;
        const animeId = ev.anime_id && UUID_RE.test(ev.anime_id) ? ev.anime_id : null;
        const episodeId = ev.episode_id && UUID_RE.test(ev.episode_id) ? ev.episode_id : (UUID_RE.test(videoId) ? videoId : null);
        const pos = Math.max(0, Math.round(Number(ev.position_seconds || 0)));
        const dur = Math.max(0, Math.round(Number(ev.duration_seconds || 0)));
        const pct = dur > 0 ? Math.min(100, Math.max(0, Number(((pos / dur) * 100).toFixed(2)))) : 0;
        const delta = Math.min(300, Math.max(0, Math.round(Number(ev.watched_delta_seconds || 0))));

        // Detect replay on video_start if visitor already started this video in an earlier playback
        let isReplay = Boolean(ev.is_replay);
        if (evType === 'video_start' && !isReplay) {
          const prevStart = await client.query(
            `SELECT 1 FROM analytics_video_events
             WHERE visitor_id = $1 AND video_id = $2 AND event_type = 'video_start' AND playback_id <> $3
             LIMIT 1`,
            [visitor.id, videoId, playbackId]
          );
          isReplay = prevStart.rowCount > 0;
        }

        await client.query(
          `INSERT INTO analytics_video_events (
             event_uid, playback_id, video_id, anime_id, episode_id,
             visitor_id, session_id, user_id, event_type,
             position_seconds, duration_seconds, percent_watched,
             watched_delta_seconds, is_replay, device_type, occurred_at
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
           ON CONFLICT (event_uid) DO NOTHING`,
          [
            evUid,
            playbackId,
            videoId,
            animeId,
            episodeId,
            visitor.id,
            session.id,
            serverUserId,
            evType,
            pos,
            dur,
            pct,
            delta,
            isReplay,
            deviceType,
            safeTime,
          ]
        );
      }

      if (evType === 'session_end') {
        markSessionEnded = true;
      }
    }

    // 5. Update session & visitor aggregates
    await client.query(
      `UPDATE analytics_sessions
       SET last_activity_at = now(),
           exit_path = $2,
           page_views_count = page_views_count + $3,
           duration_seconds = GREATEST(duration_seconds, EXTRACT(EPOCH FROM (now() - started_at))::int),
           ended_at = CASE WHEN $4 THEN now() ELSE ended_at END
       WHERE id = $1`,
      [session.id, latestPath, sessionPageViewDelta, markSessionEnded]
    );

    if (sessionPageViewDelta > 0 || accepted > 0) {
      await client.query(
        `UPDATE analytics_visitors
         SET last_seen_at = now(),
             page_view_count = page_view_count + $2
         WHERE id = $1`,
        [visitor.id, sessionPageViewDelta]
      );
    }

    return {
      accepted,
      deduplicated,
      created_session: createdNewSession,
      visitorKey: effectiveVisitorKey,
      sessionKey: finalSessionKey,
    };
  });

  if (outcome.accepted > 0) invalidateAnalyticsCache();
  return outcome;
}

// =============================================================================
// DAILY AGGREGATION & RETENTION CLEANUP (CALLED BY SCHEDULER + ADMIN)
// =============================================================================
export async function aggregateDailyStatsForDates(dates) {
  let updated = 0;
  for (const dateStr of dates) {
    await pool.query(
      `INSERT INTO analytics_daily_stats (
         stat_date, unique_visitors, total_sessions, page_views,
         new_visitors, returning_visitors, authenticated_visitors, anonymous_visitors,
         new_registrations, avg_session_duration_seconds, avg_pages_per_session,
         video_starts, video_completes, updated_at
       )
       SELECT
         $1::date AS stat_date,
         COALESCE(s.unique_visitors, 0),
         COALESCE(s.total_sessions, 0),
         COALESCE(p.page_views, 0),
         COALESCE(s.new_visitors, 0),
         COALESCE(s.returning_visitors, 0),
         COALESCE(s.authenticated_visitors, 0),
         COALESCE(s.anonymous_visitors, 0),
         COALESCE(r.new_registrations, 0),
         COALESCE(s.avg_duration, 0),
         COALESCE(s.avg_pages, 0),
         COALESCE(v.video_starts, 0),
         COALESCE(v.video_completes, 0),
         now()
       FROM
         (SELECT
            COUNT(DISTINCT visitor_id)::int AS unique_visitors,
            COUNT(*)::int AS total_sessions,
            COUNT(DISTINCT visitor_id) FILTER (WHERE is_returning = false)::int AS new_visitors,
            COUNT(DISTINCT visitor_id) FILTER (WHERE is_returning = true)::int AS returning_visitors,
            COUNT(DISTINCT visitor_id) FILTER (WHERE user_id IS NOT NULL)::int AS authenticated_visitors,
            COUNT(DISTINCT visitor_id) FILTER (WHERE user_id IS NULL)::int AS anonymous_visitors,
            COALESCE(ROUND(AVG(duration_seconds))::int, 0) AS avg_duration,
            COALESCE(ROUND(AVG(page_views_count)::numeric, 2), 0) AS avg_pages
          FROM analytics_sessions
          WHERE started_at >= $1::date AND started_at < ($1::date + interval '1 day')
         ) s,
         (SELECT COUNT(*)::int AS page_views
          FROM analytics_page_views
          WHERE content_type = 'page' AND occurred_at >= $1::date AND occurred_at < ($1::date + interval '1 day')
         ) p,
         (SELECT COUNT(*)::int AS new_registrations
          FROM users
          WHERE created_at >= $1::date AND created_at < ($1::date + interval '1 day')
         ) r,
         (SELECT
            COUNT(*) FILTER (WHERE event_type = 'video_start')::int AS video_starts,
            COUNT(*) FILTER (WHERE event_type = 'video_complete')::int AS video_completes
          FROM analytics_video_events
          WHERE occurred_at >= $1::date AND occurred_at < ($1::date + interval '1 day')
         ) v
       ON CONFLICT (stat_date) DO UPDATE SET
         unique_visitors = EXCLUDED.unique_visitors,
         total_sessions = EXCLUDED.total_sessions,
         page_views = EXCLUDED.page_views,
         new_visitors = EXCLUDED.new_visitors,
         returning_visitors = EXCLUDED.returning_visitors,
         authenticated_visitors = EXCLUDED.authenticated_visitors,
         anonymous_visitors = EXCLUDED.anonymous_visitors,
         new_registrations = EXCLUDED.new_registrations,
         avg_session_duration_seconds = EXCLUDED.avg_session_duration_seconds,
         avg_pages_per_session = EXCLUDED.avg_pages_per_session,
         video_starts = EXCLUDED.video_starts,
         video_completes = EXCLUDED.video_completes,
         updated_at = now()`,
      [dateStr]
    );
    updated += 1;
  }
  return updated;
}

export async function runAnalyticsMaintenance() {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const yesterday = new Date(now.getTime() - 86400_000).toISOString().slice(0, 10);

  // Close stale open sessions
  const timeoutMin = config.analyticsSessionTimeoutMinutes;
  await pool.query(
    `UPDATE analytics_sessions
     SET ended_at = last_activity_at,
         duration_seconds = GREATEST(duration_seconds, EXTRACT(EPOCH FROM (last_activity_at - started_at))::int)
     WHERE ended_at IS NULL
       AND last_activity_at < now() - ($1 || ' minutes')::interval`,
    [String(timeoutMin)]
  );

  // Roll up yesterday & today
  await aggregateDailyStatsForDates([yesterday, today]);

  // Prune raw events older than retention window (daily rollups stay intact)
  const retentionDays = config.analyticsRawRetentionDays;
  const prunedEvents = await pool.query(
    `DELETE FROM analytics_events WHERE occurred_at < now() - ($1 || ' days')::interval`,
    [String(retentionDays)]
  );
  const prunedPageViews = await pool.query(
    `DELETE FROM analytics_page_views WHERE occurred_at < now() - ($1 || ' days')::interval`,
    [String(retentionDays)]
  );
  const prunedVideo = await pool.query(
    `DELETE FROM analytics_video_events WHERE occurred_at < now() - ($1 || ' days')::interval`,
    [String(retentionDays)]
  );

  return {
    dates_aggregated: [yesterday, today],
    pruned: {
      events: prunedEvents.rowCount,
      page_views: prunedPageViews.rowCount,
      video_events: prunedVideo.rowCount,
    },
  };
}

// =============================================================================
// DATE RANGE RESOLVER FOR ADMIN REPORTS
// =============================================================================
export function resolveDateRange({ preset = '7d', from, to } = {}) {
  const now = new Date();
  const startOfDayUtc = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const todayStart = startOfDayUtc(now);
  const tomorrowStart = new Date(todayStart.getTime() + 86400_000);

  let start;
  let end = tomorrowStart;

  if (preset === 'today') {
    start = todayStart;
  } else if (preset === 'yesterday') {
    start = new Date(todayStart.getTime() - 86400_000);
    end = todayStart;
  } else if (preset === '28d') {
    start = new Date(todayStart.getTime() - 27 * 86400_000);
  } else if (preset === '90d') {
    start = new Date(todayStart.getTime() - 89 * 86400_000);
  } else if (preset === 'this_month') {
    start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  } else if (preset === 'last_month') {
    start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  } else if (preset === 'custom' && from && to) {
    const f = new Date(`${from}T00:00:00.000Z`);
    const t = new Date(`${to}T00:00:00.000Z`);
    if (!Number.isNaN(f.getTime()) && !Number.isNaN(t.getTime()) && f <= t) {
      start = f;
      end = new Date(t.getTime() + 86400_000);
    } else {
      start = new Date(todayStart.getTime() - 6 * 86400_000);
    }
  } else {
    // default 7d
    start = new Date(todayStart.getTime() - 6 * 86400_000);
  }

  return {
    preset,
    from: start.toISOString(),
    to: end.toISOString(),
    fromDate: start.toISOString().slice(0, 10),
    toDate: new Date(end.getTime() - 1).toISOString().slice(0, 10),
  };
}

// =============================================================================
// ADMIN ANALYTICS REPORTS (CACHED, REAL POSTGRES DATA ONLY)
// =============================================================================
export async function getOverviewReport(range, { bypassCache = false } = {}) {
  const cacheKey = `overview:${range.from}:${range.to}`;
  if (!bypassCache) {
    const cached = getCachedReport(cacheKey);
    if (cached) return cached;
  }

  const [kpiRes, pvRes, regRes, totalUsersRes, seriesRes] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(DISTINCT visitor_id)::int AS unique_visitors,
         COUNT(*)::int AS total_visits,
         COUNT(DISTINCT user_id) FILTER (WHERE user_id IS NOT NULL)::int AS registered_visitors,
         COUNT(DISTINCT visitor_id) FILTER (WHERE is_returning = true)::int AS returning_visitors,
         COALESCE(ROUND(AVG(duration_seconds))::int, 0) AS avg_session_duration_seconds,
         COALESCE(ROUND(AVG(page_views_count)::numeric, 2), 0)::float AS avg_pages_per_session
       FROM analytics_sessions
       WHERE started_at >= $1::timestamptz AND started_at < $2::timestamptz`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS page_views
       FROM analytics_page_views
       WHERE content_type = 'page' AND occurred_at >= $1::timestamptz AND occurred_at < $2::timestamptz`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS new_registrations
       FROM users
       WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz`,
      [range.from, range.to]
    ),
    pool.query('SELECT COUNT(*)::int AS total_registered_users FROM users'),
    pool.query(
      `WITH days AS (
         SELECT generate_series($1::date, $2::date, interval '1 day')::date AS day
       ),
       sess AS (
         SELECT started_at::date AS day,
                COUNT(DISTINCT visitor_id)::int AS unique_visitors,
                COUNT(*)::int AS total_visits,
                COUNT(DISTINCT visitor_id) FILTER (WHERE is_returning = true)::int AS returning_visitors
         FROM analytics_sessions
         WHERE started_at >= $3::timestamptz AND started_at < $4::timestamptz
         GROUP BY 1
       ),
       pvs AS (
         SELECT occurred_at::date AS day, COUNT(*)::int AS page_views
         FROM analytics_page_views
         WHERE content_type = 'page' AND occurred_at >= $3::timestamptz AND occurred_at < $4::timestamptz
         GROUP BY 1
       ),
       regs AS (
         SELECT created_at::date AS day, COUNT(*)::int AS new_registrations
         FROM users
         WHERE created_at >= $3::timestamptz AND created_at < $4::timestamptz
         GROUP BY 1
       )
       SELECT
         d.day::text AS date,
         COALESCE(s.unique_visitors, 0)::int AS unique_visitors,
         COALESCE(s.total_visits, 0)::int AS total_visits,
         COALESCE(p.page_views, 0)::int AS page_views,
         COALESCE(s.returning_visitors, 0)::int AS returning_visitors,
         COALESCE(r.new_registrations, 0)::int AS new_registrations
       FROM days d
       LEFT JOIN sess s ON s.day = d.day
       LEFT JOIN pvs p ON p.day = d.day
       LEFT JOIN regs r ON r.day = d.day
       ORDER BY d.day ASC`,
      [range.fromDate, range.toDate, range.from, range.to]
    ),
  ]);

  const k = kpiRes.rows[0] || {};
  const data = {
    range,
    kpis: {
      unique_visitors: k.unique_visitors || 0,
      total_visits: k.total_visits || 0,
      page_views: pvRes.rows[0]?.page_views || 0,
      registered_visitors: k.registered_visitors || 0,
      total_registered_users: totalUsersRes.rows[0]?.total_registered_users || 0,
      new_registrations: regRes.rows[0]?.new_registrations || 0,
      returning_visitors: k.returning_visitors || 0,
      avg_session_duration_seconds: k.avg_session_duration_seconds || 0,
      avg_pages_per_session: Number(k.avg_pages_per_session || 0),
    },
    series: seriesRes.rows,
  };

  setCachedReport(cacheKey, data);
  return data;
}

export async function getAudienceReport(range, { bypassCache = false } = {}) {
  const cacheKey = `audience:${range.from}:${range.to}`;
  if (!bypassCache) {
    const cached = getCachedReport(cacheKey);
    if (cached) return cached;
  }

  const [splitRes, devicesRes, browsersRes, osRes, geoRes, regSeriesRes] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(DISTINCT visitor_id)::int AS total_unique,
         COUNT(DISTINCT visitor_id) FILTER (WHERE is_returning = false)::int AS new_visitors,
         COUNT(DISTINCT visitor_id) FILTER (WHERE is_returning = true)::int AS returning_visitors,
         COUNT(DISTINCT visitor_id) FILTER (WHERE user_id IS NOT NULL)::int AS authenticated_visitors,
         COUNT(DISTINCT visitor_id) FILTER (WHERE user_id IS NULL)::int AS anonymous_visitors,
         COUNT(*)::int AS total_sessions,
         COUNT(*) FILTER (WHERE is_returning = true)::int AS returning_sessions
       FROM analytics_sessions
       WHERE started_at >= $1::timestamptz AND started_at < $2::timestamptz`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT device_type AS label, COUNT(*)::int AS sessions, COUNT(DISTINCT visitor_id)::int AS visitors
       FROM analytics_sessions
       WHERE started_at >= $1::timestamptz AND started_at < $2::timestamptz
       GROUP BY device_type ORDER BY sessions DESC`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT browser AS label, COUNT(*)::int AS sessions, COUNT(DISTINCT visitor_id)::int AS visitors
       FROM analytics_sessions
       WHERE started_at >= $1::timestamptz AND started_at < $2::timestamptz
       GROUP BY browser ORDER BY sessions DESC LIMIT 10`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT os AS label, COUNT(*)::int AS sessions, COUNT(DISTINCT visitor_id)::int AS visitors
       FROM analytics_sessions
       WHERE started_at >= $1::timestamptz AND started_at < $2::timestamptz
       GROUP BY os ORDER BY sessions DESC LIMIT 10`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT country_code, COUNT(DISTINCT visitor_id)::int AS visitors, COUNT(*)::int AS sessions
       FROM analytics_sessions
       WHERE started_at >= $1::timestamptz AND started_at < $2::timestamptz
         AND country_code IS NOT NULL
       GROUP BY country_code ORDER BY visitors DESC LIMIT 20`,
      [range.from, range.to]
    ),
    pool.query(
      `WITH days AS (
         SELECT generate_series($1::date, $2::date, interval '1 day')::date AS day
       ),
       regs AS (
         SELECT created_at::date AS day, COUNT(*)::int AS registrations
         FROM users
         WHERE created_at >= $3::timestamptz AND created_at < $4::timestamptz
         GROUP BY 1
       )
       SELECT d.day::text AS date, COALESCE(r.registrations, 0)::int AS registrations
       FROM days d LEFT JOIN regs r ON r.day = d.day
       ORDER BY d.day ASC`,
      [range.fromDate, range.toDate, range.from, range.to]
    ),
  ]);

  const sp = splitRes.rows[0] || {};
  const returnRate = sp.total_sessions > 0 ? Number(((sp.returning_sessions / sp.total_sessions) * 100).toFixed(1)) : 0;

  const data = {
    range,
    summary: {
      total_unique: sp.total_unique || 0,
      new_visitors: sp.new_visitors || 0,
      returning_visitors: sp.returning_visitors || 0,
      authenticated_visitors: sp.authenticated_visitors || 0,
      anonymous_visitors: sp.anonymous_visitors || 0,
      returning_sessions_share_percent: returnRate,
    },
    registrations_series: regSeriesRes.rows,
    devices: devicesRes.rows,
    browsers: browsersRes.rows,
    os: osRes.rows,
    countries: geoRes.rows,
  };

  setCachedReport(cacheKey, data);
  return data;
}

export async function getContentReport(range, { bypassCache = false } = {}) {
  const cacheKey = `content:${range.from}:${range.to}`;
  if (!bypassCache) {
    const cached = getCachedReport(cacheKey);
    if (cached) return cached;
  }

  const [pagesRes, animeRes, episodesRes, trailersRes, actorsRes] = await Promise.all([
    pool.query(
      `SELECT path,
              MAX(page_title) AS title,
              COUNT(*)::int AS views,
              COUNT(DISTINCT visitor_id)::int AS unique_visitors,
              COALESCE(ROUND(AVG(NULLIF(duration_seconds, 0)))::int, 0) AS avg_time_seconds
       FROM analytics_page_views
       WHERE content_type = 'page' AND occurred_at >= $1::timestamptz AND occurred_at < $2::timestamptz
       GROUP BY path
       ORDER BY views DESC
       LIMIT 25`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT pv.content_id AS slug,
              COALESCE(MAX(a.title), MAX(pv.content_title), pv.content_id) AS title,
              COUNT(*)::int AS views,
              COUNT(DISTINCT pv.visitor_id)::int AS unique_visitors
       FROM analytics_page_views pv
       LEFT JOIN anime a ON a.slug = pv.content_id OR a.id::text = pv.content_id
       WHERE pv.content_type = 'anime' AND pv.content_id IS NOT NULL
         AND pv.occurred_at >= $1::timestamptz AND pv.occurred_at < $2::timestamptz
       GROUP BY pv.content_id
       ORDER BY views DESC
       LIMIT 25`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT pv.content_id AS episode_id,
              COALESCE(MAX(a.title || ' · S' || s.number || 'E' || COALESCE(e.display_number, e.number::text)), MAX(pv.content_title), pv.content_id) AS title,
              COUNT(*)::int AS views,
              COUNT(DISTINCT pv.visitor_id)::int AS unique_visitors
       FROM analytics_page_views pv
       LEFT JOIN episodes e ON e.id::text = pv.content_id
       LEFT JOIN seasons s ON s.id = e.season_id
       LEFT JOIN anime a ON a.id = e.anime_id
       WHERE pv.content_type = 'episode' AND pv.content_id IS NOT NULL
         AND pv.occurred_at >= $1::timestamptz AND pv.occurred_at < $2::timestamptz
       GROUP BY pv.content_id
       ORDER BY views DESC
       LIMIT 25`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT pv.content_id AS trailer_id,
              COALESCE(MAX(a.title), MAX(pv.content_title), pv.content_id) AS title,
              COUNT(*)::int AS views,
              COUNT(DISTINCT pv.visitor_id)::int AS unique_visitors
       FROM analytics_page_views pv
       LEFT JOIN anime a ON a.slug = pv.content_id OR a.id::text = pv.content_id
       WHERE pv.content_type = 'trailer' AND pv.content_id IS NOT NULL
         AND pv.occurred_at >= $1::timestamptz AND pv.occurred_at < $2::timestamptz
       GROUP BY pv.content_id
       ORDER BY views DESC
       LIMIT 25`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT pv.content_id AS username,
              COALESCE(MAX(tm.display_name), MAX(pv.content_title), pv.content_id) AS display_name,
              COUNT(*)::int AS views,
              COUNT(DISTINCT pv.visitor_id)::int AS unique_visitors
       FROM analytics_page_views pv
       LEFT JOIN team_members tm ON lower(tm.username) = lower(pv.content_id)
       WHERE pv.content_type = 'actor' AND pv.content_id IS NOT NULL
         AND pv.occurred_at >= $1::timestamptz AND pv.occurred_at < $2::timestamptz
       GROUP BY pv.content_id
       ORDER BY views DESC
       LIMIT 25`,
      [range.from, range.to]
    ),
  ]);

  const data = {
    range,
    top_pages: pagesRes.rows,
    top_projects: animeRes.rows,
    top_episodes: episodesRes.rows,
    top_trailers: trailersRes.rows,
    top_actors: actorsRes.rows,
  };

  setCachedReport(cacheKey, data);
  return data;
}

export async function getVideoReport(range, { bypassCache = false } = {}) {
  const cacheKey = `video:${range.from}:${range.to}`;
  if (!bypassCache) {
    const cached = getCachedReport(cacheKey);
    if (cached) return cached;
  }

  const [summaryRes, playbackAggRes, perVideoRes] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE event_type = 'video_start')::int AS starts,
         COUNT(DISTINCT visitor_id) FILTER (WHERE event_type = 'video_start')::int AS unique_viewers,
         COUNT(*) FILTER (WHERE event_type = 'video_start' AND is_replay = true)::int AS replays,
         COUNT(*) FILTER (WHERE event_type = 'video_25_percent')::int AS reached_25,
         COUNT(*) FILTER (WHERE event_type = 'video_50_percent')::int AS reached_50,
         COUNT(*) FILTER (WHERE event_type = 'video_75_percent')::int AS reached_75,
         COUNT(*) FILTER (WHERE event_type = 'video_90_percent')::int AS reached_90,
         COUNT(*) FILTER (WHERE event_type = 'video_complete')::int AS completes
       FROM analytics_video_events
       WHERE occurred_at >= $1::timestamptz AND occurred_at < $2::timestamptz`,
      [range.from, range.to]
    ),
    pool.query(
      `WITH pb AS (
         SELECT playback_id,
                GREATEST(SUM(watched_delta_seconds), MAX(position_seconds))::int AS watch_seconds,
                MAX(percent_watched) AS max_pct
         FROM analytics_video_events
         WHERE occurred_at >= $1::timestamptz AND occurred_at < $2::timestamptz
         GROUP BY playback_id
       )
       SELECT
         COALESCE(ROUND(AVG(watch_seconds))::int, 0) AS avg_watch_seconds,
         COALESCE(ROUND(AVG(max_pct)::numeric, 1), 0)::float AS avg_completion_percent
       FROM pb`,
      [range.from, range.to]
    ),
    pool.query(
      `WITH pb AS (
         SELECT video_id, episode_id, playback_id, visitor_id,
                BOOL_OR(event_type = 'video_start') AS started,
                BOOL_OR(event_type = 'video_start' AND is_replay) AS replayed,
                BOOL_OR(event_type = 'video_complete') AS completed,
                GREATEST(SUM(watched_delta_seconds), MAX(position_seconds))::int AS watch_seconds,
                MAX(percent_watched) AS max_pct
         FROM analytics_video_events
         WHERE occurred_at >= $1::timestamptz AND occurred_at < $2::timestamptz
         GROUP BY video_id, episode_id, playback_id, visitor_id
       )
       SELECT
         pb.video_id,
         COALESCE(MAX(a.title || ' · S' || s.number || 'E' || COALESCE(e.display_number, e.number::text)), pb.video_id) AS title,
         COUNT(*) FILTER (WHERE pb.started)::int AS starts,
         COUNT(DISTINCT pb.visitor_id) FILTER (WHERE pb.started)::int AS unique_viewers,
         COUNT(*) FILTER (WHERE pb.completed)::int AS completes,
         COUNT(*) FILTER (WHERE pb.replayed)::int AS replays,
         COALESCE(ROUND(AVG(pb.watch_seconds))::int, 0) AS avg_watch_seconds,
         COALESCE(ROUND(AVG(pb.max_pct)::numeric, 1), 0)::float AS avg_completion_percent
       FROM pb
       LEFT JOIN episodes e ON e.id = pb.episode_id OR e.id::text = pb.video_id
       LEFT JOIN seasons s ON s.id = e.season_id
       LEFT JOIN anime a ON a.id = e.anime_id
       GROUP BY pb.video_id
       ORDER BY starts DESC
       LIMIT 30`,
      [range.from, range.to]
    ),
  ]);

  const s = summaryRes.rows[0] || {};
  const p = playbackAggRes.rows[0] || {};
  const data = {
    range,
    summary: {
      starts: s.starts || 0,
      unique_viewers: s.unique_viewers || 0,
      avg_watch_seconds: p.avg_watch_seconds || 0,
      avg_completion_percent: Number(p.avg_completion_percent || 0),
      completes: s.completes || 0,
      replays: s.replays || 0,
    },
    funnel: {
      start: s.starts || 0,
      p25: s.reached_25 || 0,
      p50: s.reached_50 || 0,
      p75: s.reached_75 || 0,
      p90: s.reached_90 || 0,
      complete: s.completes || 0,
    },
    videos: perVideoRes.rows,
  };

  setCachedReport(cacheKey, data);
  return data;
}

export async function getSourcesReport(range, { bypassCache = false } = {}) {
  const cacheKey = `sources:${range.from}:${range.to}`;
  if (!bypassCache) {
    const cached = getCachedReport(cacheKey);
    if (cached) return cached;
  }

  const [channelsRes, referrersRes, telegramRes, youtubeRes, utmRes, shortLinksRes] = await Promise.all([
    pool.query(
      `SELECT traffic_source AS source,
              COUNT(*)::int AS sessions,
              COUNT(DISTINCT visitor_id)::int AS unique_visitors,
              COALESCE(SUM(page_views_count), 0)::int AS page_views,
              COALESCE(ROUND(AVG(duration_seconds))::int, 0) AS avg_duration_seconds
       FROM analytics_sessions
       WHERE started_at >= $1::timestamptz AND started_at < $2::timestamptz
       GROUP BY traffic_source
       ORDER BY sessions DESC`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT referrer_host,
              COUNT(*)::int AS sessions,
              COUNT(DISTINCT visitor_id)::int AS unique_visitors
       FROM analytics_sessions
       WHERE started_at >= $1::timestamptz AND started_at < $2::timestamptz
         AND referrer_host IS NOT NULL
       GROUP BY referrer_host
       ORDER BY sessions DESC
       LIMIT 20`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT COALESCE(utm_campaign, short_link_code, referrer_url, 'telegram') AS label,
              utm_content,
              entry_path,
              COUNT(*)::int AS sessions,
              COUNT(DISTINCT visitor_id)::int AS unique_visitors
       FROM analytics_sessions
       WHERE started_at >= $1::timestamptz AND started_at < $2::timestamptz
         AND traffic_source = 'telegram'
       GROUP BY 1, 2, 3
       ORDER BY sessions DESC
       LIMIT 20`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT COALESCE(utm_campaign, referrer_url, 'youtube') AS label,
              utm_content,
              entry_path,
              COUNT(*)::int AS sessions,
              COUNT(DISTINCT visitor_id)::int AS unique_visitors
       FROM analytics_sessions
       WHERE started_at >= $1::timestamptz AND started_at < $2::timestamptz
         AND traffic_source = 'youtube'
       GROUP BY 1, 2, 3
       ORDER BY sessions DESC
       LIMIT 20`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT utm_source, utm_medium, utm_campaign, utm_content, utm_term,
              COUNT(*)::int AS sessions,
              COUNT(DISTINCT visitor_id)::int AS unique_visitors,
              COALESCE(SUM(page_views_count), 0)::int AS page_views
       FROM analytics_sessions
       WHERE started_at >= $1::timestamptz AND started_at < $2::timestamptz
         AND (utm_source IS NOT NULL OR utm_campaign IS NOT NULL)
       GROUP BY utm_source, utm_medium, utm_campaign, utm_content, utm_term
       ORDER BY sessions DESC
       LIMIT 30`,
      [range.from, range.to]
    ),
    pool.query(
      `SELECT COALESCE(short_link_code, 'root') AS code,
              COALESCE(short_link_target, entry_path) AS target,
              utm_campaign,
              COUNT(*)::int AS sessions,
              COUNT(DISTINCT visitor_id)::int AS unique_visitors
       FROM analytics_sessions
       WHERE started_at >= $1::timestamptz AND started_at < $2::timestamptz
         AND (traffic_source = 'shortlink' OR short_link_code IS NOT NULL)
       GROUP BY 1, 2, 3
       ORDER BY sessions DESC
       LIMIT 25`,
      [range.from, range.to]
    ),
  ]);

  const data = {
    range,
    channels: channelsRes.rows,
    referrers: referrersRes.rows,
    telegram_links: telegramRes.rows,
    youtube_links: youtubeRes.rows,
    utm_campaigns: utmRes.rows,
    short_links: shortLinksRes.rows,
  };

  setCachedReport(cacheKey, data);
  return data;
}

export async function getUserAnalyticsReport(userId) {
  // Never select passwords, tokens, OAuth secrets, or sensitive credentials
  const userRes = await pool.query(
    `SELECT id, username, display_name, avatar_url, role, is_banned, created_at, last_login_at
     FROM users
     WHERE id = $1`,
    [userId]
  );
  if (userRes.rowCount === 0) return null;

  const [statsRes, projectsRes, episodesRes, videoRes, sessionsRes] = await Promise.all([
    pool.query(
      `SELECT
         MIN(started_at) AS first_visit_at,
         MAX(last_activity_at) AS last_activity_at,
         COUNT(*)::int AS total_visits,
         COUNT(*) FILTER (WHERE is_returning = true)::int AS return_visits,
         COALESCE(SUM(page_views_count), 0)::int AS total_page_views,
         COALESCE(ROUND(AVG(duration_seconds))::int, 0) AS avg_session_duration_seconds
       FROM analytics_sessions
       WHERE user_id = $1`,
      [userId]
    ),
    pool.query(
      `SELECT pv.content_id AS slug,
              COALESCE(MAX(a.title), MAX(pv.content_title), pv.content_id) AS title,
              COUNT(*)::int AS views,
              MAX(pv.occurred_at) AS last_viewed_at
       FROM analytics_page_views pv
       LEFT JOIN anime a ON a.slug = pv.content_id OR a.id::text = pv.content_id
       WHERE pv.user_id = $1 AND pv.content_type = 'anime' AND pv.content_id IS NOT NULL
       GROUP BY pv.content_id
       ORDER BY last_viewed_at DESC
       LIMIT 20`,
      [userId]
    ),
    pool.query(
      `SELECT pv.content_id AS episode_id,
              COALESCE(MAX(a.title || ' · S' || s.number || 'E' || COALESCE(e.display_number, e.number::text)), MAX(pv.content_title), pv.content_id) AS title,
              COUNT(*)::int AS views,
              MAX(pv.occurred_at) AS last_viewed_at
       FROM analytics_page_views pv
       LEFT JOIN episodes e ON e.id::text = pv.content_id
       LEFT JOIN seasons s ON s.id = e.season_id
       LEFT JOIN anime a ON a.id = e.anime_id
       WHERE pv.user_id = $1 AND pv.content_type = 'episode' AND pv.content_id IS NOT NULL
       GROUP BY pv.content_id
       ORDER BY last_viewed_at DESC
       LIMIT 20`,
      [userId]
    ),
    pool.query(
      `SELECT
         ve.video_id,
         COALESCE(MAX(a.title || ' · S' || s.number || 'E' || COALESCE(e.display_number, e.number::text)), ve.video_id) AS title,
         COUNT(*) FILTER (WHERE ve.event_type = 'video_start')::int AS starts,
         BOOL_OR(ve.event_type = 'video_complete') AS completed,
         MAX(ve.position_seconds)::int AS max_position_seconds,
         MAX(ve.duration_seconds)::int AS duration_seconds,
         MAX(ve.percent_watched)::float AS max_percent,
         MAX(ve.occurred_at) AS last_watched_at
       FROM analytics_video_events ve
       LEFT JOIN episodes e ON e.id = ve.episode_id OR e.id::text = ve.video_id
       LEFT JOIN seasons s ON s.id = e.season_id
       LEFT JOIN anime a ON a.id = e.anime_id
       WHERE ve.user_id = $1
       GROUP BY ve.video_id
       ORDER BY last_watched_at DESC
       LIMIT 25`,
      [userId]
    ),
    pool.query(
      `SELECT id, started_at, last_activity_at, duration_seconds, page_views_count,
              traffic_source, utm_campaign, device_type, browser, os, entry_path
       FROM analytics_sessions
       WHERE user_id = $1
       ORDER BY started_at DESC
       LIMIT 15`,
      [userId]
    ),
  ]);

  const st = statsRes.rows[0] || {};
  return {
    user: userRes.rows[0],
    summary: {
      registered_at: userRes.rows[0].created_at,
      first_visit_at: st.first_visit_at || null,
      last_activity_at: st.last_activity_at || userRes.rows[0].last_login_at || null,
      total_visits: st.total_visits || 0,
      return_visits: st.return_visits || 0,
      total_page_views: st.total_page_views || 0,
      avg_session_duration_seconds: st.avg_session_duration_seconds || 0,
    },
    viewed_projects: projectsRes.rows,
    viewed_episodes: episodesRes.rows,
    video_history: videoRes.rows,
    recent_sessions: sessionsRes.rows,
  };
}

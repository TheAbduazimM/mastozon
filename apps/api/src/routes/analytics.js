import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { optionalAuth, requireAuth, requireRole } from '../middleware/auth.js';
import { ApiError, asyncHandler, ok } from '../middleware/errorHandler.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { assertUuid, parseBody } from '../middleware/validate.js';
import {
  ANALYTICS_EVENT_TYPES,
  anonymizeUserAnalytics,
  getAudienceReport,
  getConsentState,
  getContentReport,
  getOverviewReport,
  getSourcesReport,
  getUserAnalyticsReport,
  getVideoReport,
  ingestEventsBatch,
  resolveDateRange,
  runAnalyticsMaintenance,
  saveConsentState,
  setVisitorCookie,
} from '../services/analyticsService.js';

const collectLimiter = rateLimit({ windowMs: 60_000, max: 120, keyPrefix: 'analytics_collect' });
const consentLimiter = rateLimit({ windowMs: 60_000, max: 30, keyPrefix: 'analytics_consent' });
const adminAnalyticsLimiter = rateLimit({ windowMs: 60_000, max: 120, keyPrefix: 'analytics_admin' });

const eventItemSchema = z.object({
  event_uid: z.string().trim().min(8).max(128),
  event_type: z.enum(ANALYTICS_EVENT_TYPES),
  path: z.string().trim().max(500).optional().default('/'),
  page_title: z.string().trim().max(240).nullable().optional(),
  entity_type: z.string().trim().max(40).nullable().optional(),
  entity_id: z.string().trim().max(160).nullable().optional(),
  entity_label: z.string().trim().max(240).nullable().optional(),
  duration_seconds: z.number().min(0).max(14400).optional(),
  // Video telemetry fields
  playback_id: z.string().trim().min(8).max(128).optional(),
  video_id: z.string().trim().max(160).optional(),
  anime_id: z.string().trim().max(64).nullable().optional(),
  episode_id: z.string().trim().max(64).nullable().optional(),
  position_seconds: z.number().min(0).max(86400).optional(),
  watched_delta_seconds: z.number().min(0).max(300).optional(),
  is_replay: z.boolean().optional(),
  occurred_at: z.string().max(64).optional(),
  meta: z.record(z.string().max(40), z.union([z.string().max(200), z.number(), z.boolean(), z.null()])).optional(),
});

const attributionSchema = z
  .object({
    referrer: z.string().max(600).nullable().optional(),
    utm_source: z.string().max(120).nullable().optional(),
    utm_medium: z.string().max(120).nullable().optional(),
    utm_campaign: z.string().max(160).nullable().optional(),
    utm_content: z.string().max(160).nullable().optional(),
    utm_term: z.string().max(160).nullable().optional(),
    short_link_code: z.string().max(80).nullable().optional(),
    short_link_target: z.string().max(300).nullable().optional(),
  })
  .optional()
  .default({});

const collectBatchSchema = z.object({
  visitor_key: z.string().trim().min(16).max(128).optional(),
  session_key: z.string().trim().min(12).max(128).optional(),
  attribution: attributionSchema,
  events: z.array(eventItemSchema).min(1).max(50),
});

const consentSchema = z.object({
  visitor_key: z.string().trim().min(16).max(128).optional(),
  analytics_allowed: z.boolean(),
  link_history_allowed: z.boolean().optional().default(false),
  geo_allowed: z.boolean().optional().default(false),
  policy_version: z.string().trim().max(20).optional().default('1.0'),
});

function parseBeaconBody(rawBody) {
  if (typeof rawBody === 'string') {
    try {
      return JSON.parse(rawBody);
    } catch {
      throw new ApiError(400, 'INVALID_JSON', 'Malformed JSON payload');
    }
  }
  return rawBody;
}

// =============================================================================
// PUBLIC ANALYTICS ROUTER (/api/v1/analytics & /api/analytics)
// =============================================================================
export const analyticsPublicRouter = Router();

// POST /api/v1/analytics/collect — Batch event ingestion (supports fetch & sendBeacon)
analyticsPublicRouter.post(
  '/collect',
  collectLimiter,
  optionalAuth,
  asyncHandler(async (req, res) => {
    const raw = parseBeaconBody(req.body);
    const body = parseBody(collectBatchSchema, raw);
    const cookieVid = req.cookies?.[config.analyticsVisitorCookieName];
    const visitorKey = cookieVid || body.visitor_key;

    const result = await ingestEventsBatch({
      req,
      visitorKey,
      sessionKey: body.session_key,
      attribution: body.attribution,
      events: body.events,
    });

    if (!result.opted_out && result.visitorKey) {
      setVisitorCookie(res, result.visitorKey);
    }

    return ok(res, {
      accepted: result.accepted,
      deduplicated: result.deduplicated,
      opted_out: Boolean(result.opted_out),
      visitor_key: result.opted_out ? null : result.visitorKey,
      session_key: result.opted_out ? null : result.sessionKey,
    });
  })
);

// GET /api/v1/analytics/consent — Retrieve current visitor/user consent settings
analyticsPublicRouter.get(
  '/consent',
  consentLimiter,
  optionalAuth,
  asyncHandler(async (req, res) => {
    const cookieVid = req.cookies?.[config.analyticsVisitorCookieName];
    const queryVid = typeof req.query.visitor_key === 'string' ? req.query.visitor_key.trim() : null;
    const state = await getConsentState({
      visitorKey: cookieVid || queryVid || null,
      userId: req.user?.id || null,
    });
    return ok(res, state);
  })
);

// POST /api/v1/analytics/consent — Save consent / opt-out preferences
analyticsPublicRouter.post(
  '/consent',
  consentLimiter,
  optionalAuth,
  asyncHandler(async (req, res) => {
    const body = parseBody(consentSchema, req.body);
    const cookieVid = req.cookies?.[config.analyticsVisitorCookieName];
    const saved = await saveConsentState({
      visitorKey: cookieVid || body.visitor_key || null,
      userId: req.user?.id || null,
      analyticsAllowed: body.analytics_allowed,
      linkHistoryAllowed: body.analytics_allowed ? body.link_history_allowed : false,
      geoAllowed: body.analytics_allowed ? body.geo_allowed : false,
      policyVersion: body.policy_version,
    });

    if (saved.analytics_allowed) {
      setVisitorCookie(res, saved.visitorKey);
    } else {
      res.clearCookie(config.analyticsVisitorCookieName, {
        domain: config.cookieDomain,
        path: '/',
      });
    }

    return ok(res, {
      decided: true,
      analytics_allowed: saved.analytics_allowed,
      link_history_allowed: saved.link_history_allowed,
      geo_allowed: saved.geo_allowed,
      policy_version: saved.policy_version,
      visitor_key: saved.analytics_allowed ? saved.visitorKey : null,
    });
  })
);

// DELETE /api/v1/analytics/my-data — User-requested analytics deletion / anonymization
analyticsPublicRouter.delete(
  '/my-data',
  consentLimiter,
  requireAuth,
  asyncHandler(async (req, res) => {
    const summary = await anonymizeUserAnalytics(req.user.id);
    res.clearCookie(config.analyticsVisitorCookieName, {
      domain: config.cookieDomain,
      path: '/',
    });
    return ok(res, { anonymized: true, ...summary });
  })
);

// =============================================================================
// ADMIN ANALYTICS ROUTER (/api/v1/admin/analytics)
// =============================================================================
export const analyticsAdminRouter = Router();

const requireAnalyticsStaff = [requireAuth, requireRole('admin', 'moderator'), adminAnalyticsLimiter];

function extractRange(req) {
  return resolveDateRange({
    preset: typeof req.query.preset === 'string' ? req.query.preset : '7d',
    from: typeof req.query.from === 'string' ? req.query.from : undefined,
    to: typeof req.query.to === 'string' ? req.query.to : undefined,
  });
}

// GET /api/v1/admin/analytics/overview
analyticsAdminRouter.get(
  '/overview',
  ...requireAnalyticsStaff,
  asyncHandler(async (req, res) => {
    const range = extractRange(req);
    const bypassCache = req.query.nocache === '1' || req.query.nocache === 'true';
    const data = await getOverviewReport(range, { bypassCache });
    return ok(res, {
      ...data,
      permissions: {
        can_view_user_pii: Boolean(req.user.role === 'admin' && req.user.can_view_analytics_pii),
      },
    });
  })
);

// GET /api/v1/admin/analytics/audience
analyticsAdminRouter.get(
  '/audience',
  ...requireAnalyticsStaff,
  asyncHandler(async (req, res) => {
    const range = extractRange(req);
    const bypassCache = req.query.nocache === '1' || req.query.nocache === 'true';
    return ok(res, await getAudienceReport(range, { bypassCache }));
  })
);

// GET /api/v1/admin/analytics/content
analyticsAdminRouter.get(
  '/content',
  ...requireAnalyticsStaff,
  asyncHandler(async (req, res) => {
    const range = extractRange(req);
    const bypassCache = req.query.nocache === '1' || req.query.nocache === 'true';
    return ok(res, await getContentReport(range, { bypassCache }));
  })
);

// GET /api/v1/admin/analytics/video
analyticsAdminRouter.get(
  '/video',
  ...requireAnalyticsStaff,
  asyncHandler(async (req, res) => {
    const range = extractRange(req);
    const bypassCache = req.query.nocache === '1' || req.query.nocache === 'true';
    return ok(res, await getVideoReport(range, { bypassCache }));
  })
);

// GET /api/v1/admin/analytics/sources
analyticsAdminRouter.get(
  '/sources',
  ...requireAnalyticsStaff,
  asyncHandler(async (req, res) => {
    const range = extractRange(req);
    const bypassCache = req.query.nocache === '1' || req.query.nocache === 'true';
    return ok(res, await getSourcesReport(range, { bypassCache }));
  })
);

// GET /api/v1/admin/analytics/users/:userId — Individual user analytics (strict PII permission required)
analyticsAdminRouter.get(
  '/users/:userId',
  requireAuth,
  requireRole('admin'),
  adminAnalyticsLimiter,
  asyncHandler(async (req, res) => {
    if (!req.user.can_view_analytics_pii) {
      throw new ApiError(
        403,
        'ANALYTICS_PII_FORBIDDEN',
        'Недостаточно прав для просмотра индивидуальной истории пользователя (требуется can_view_analytics_pii)'
      );
    }
    const userId = assertUuid(req.params.userId, 'userId');
    const report = await getUserAnalyticsReport(userId);
    if (!report) throw new ApiError(404, 'USER_NOT_FOUND', 'Пользователь не найден');
    return ok(res, report);
  })
);

// POST /api/v1/admin/analytics/aggregate — Manual daily rollup & retention cleanup trigger
analyticsAdminRouter.post(
  '/aggregate',
  requireAuth,
  requireRole('admin'),
  adminAnalyticsLimiter,
  asyncHandler(async (_req, res) => {
    const summary = await runAnalyticsMaintenance();
    return ok(res, summary);
  })
);

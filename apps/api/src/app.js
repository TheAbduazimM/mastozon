import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { config } from './config.js';
import { checkDbHealth } from './db/pool.js';
import { buildOpenApiSpec } from './docs/openapi.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import adminCatalogRoutes from './routes/adminCatalog.js';
import adminOpsRoutes from './routes/adminOps.js';
import { analyticsAdminRouter, analyticsPublicRouter } from './routes/analytics.js';
import authRoutes from './routes/auth.js';
import catalogRoutes from './routes/catalog.js';
import mediaRoutes from './routes/media.js';
import teamRoutes from './routes/team.js';
import userRoutes from './routes/users.js';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      contentSecurityPolicy: false,
    })
  );

  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || config.corsOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(new Error(`Origin ${origin} is not allowed by CORS`));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token'],
    })
  );

  app.use(cookieParser());
  app.use(express.json({ limit: '2mb' }));
  app.use(express.text({ type: 'text/plain', limit: '512kb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));

  // Health & root info
  app.get('/health', async (_req, res) => {
    try {
      const dbOk = await checkDbHealth();
      return res.status(dbOk ? 200 : 503).json({
        status: dbOk ? 'ok' : 'degraded',
        service: `${config.brandName.toLowerCase()}-api`,
        version: '1.1.0',
      });
    } catch {
      return res.status(503).json({ status: 'error', db: 'unreachable' });
    }
  });

  // OpenAPI 3.1.0 JSON + Swagger UI (/docs)
  const openApiSpec = buildOpenApiSpec();
  app.get('/openapi.json', (_req, res) => res.json(openApiSpec));
  app.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(openApiSpec, {
      customSiteTitle: `${config.brandName} API`,
      swaggerOptions: { persistAuthorization: true },
    })
  );

  // Media serving (images, avatars, range-streamed videos, 5-min signed preview)
  app.use('/media', mediaRoutes);

  // API v1 (+ /api/team & /api/analytics aliases)
  app.use('/api/analytics', analyticsPublicRouter);
  app.use('/api/v1/analytics', analyticsPublicRouter);
  app.use('/api/v1/admin/analytics', analyticsAdminRouter);
  app.use('/api/team', teamRoutes);
  app.use('/api/v1/team', teamRoutes);
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/users', userRoutes);
  app.use('/api/v1/admin', adminOpsRoutes);
  app.use('/api/v1/admin', adminCatalogRoutes);
  app.use('/api/v1', catalogRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

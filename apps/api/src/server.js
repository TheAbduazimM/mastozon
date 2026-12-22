import { createApp } from './app.js';
import { config } from './config.js';
import { pool } from './db/pool.js';
import { startHlsTranscodeWorker } from './services/hlsTranscoderService.js';
import { ensureMediaDirs } from './services/mediaService.js';
import { startScheduler } from './services/schedulerService.js';

async function main() {
  await ensureMediaDirs();
  const app = createApp();
  const scheduler = startScheduler();
  const hlsWorker = startHlsTranscodeWorker();

  const server = app.listen(config.port, config.bindHost, () => {
    console.log(`[${config.brandName} API] listening on http://${config.bindHost}:${config.port}`);
    console.log(`[${config.brandName} API] Swagger UI: http://localhost:${config.port}/docs`);
  });

  // Allow long MP4 uploads (up to 2GB)
  server.requestTimeout = 30 * 60 * 1000;
  server.headersTimeout = 65 * 1000;

  const shutdown = async (signal) => {
    console.log(`[${config.brandName} API] received ${signal}, shutting down...`);
    if (scheduler) clearInterval(scheduler);
    if (hlsWorker) hlsWorker.stop();
    server.close(async () => {
      await pool.end().catch(() => {});
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});

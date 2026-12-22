import { config } from '../config.js';
import { pool, withTransaction } from '../db/pool.js';
import { runAnalyticsMaintenance } from './analyticsService.js';

export async function publishDueEpisodes() {
  const dueRes = await pool.query(
    `SELECT e.id, e.anime_id, e.season_id, e.number, e.title, a.title AS anime_title, a.slug AS anime_slug
     FROM episodes e
     JOIN anime a ON a.id = e.anime_id
     WHERE e.publication_status = 'draft'
       AND e.scheduled_publish_at IS NOT NULL
       AND e.scheduled_publish_at <= now()
     LIMIT 25`
  );

  for (const ep of dueRes.rows) {
    await withTransaction(async (client) => {
      const updated = await client.query(
        `UPDATE episodes
         SET publication_status = 'published',
             published_at = COALESCE(published_at, now()),
             scheduled_publish_at = NULL
         WHERE id = $1 AND publication_status = 'draft'
         RETURNING id`,
        [ep.id]
      );
      if (updated.rowCount === 0) return;

      // Notify subscribed viewers who have this anime in their list
      await client.query(
        `INSERT INTO notifications (user_id, kind, title, body, link_url, payload)
         SELECT ual.user_id,
                'new_episode',
                $2,
                $3,
                $4,
                $5::jsonb
         FROM user_anime_lists ual
         JOIN user_settings us ON us.user_id = ual.user_id
         WHERE ual.anime_id = $1
           AND us.notify_new_episodes = true
           AND (ual.is_saved = true OR ual.status IN ('watching', 'planned', 'rewatching'))`,
        [
          ep.anime_id,
          `${ep.anime_title} — серия ${ep.number}`,
          ep.title ? `Вышла новая серия: ${ep.title}` : `Вышла ${ep.number}-я серия в озвучке ${config.brandName}`,
          `/watch/${ep.id}`,
          JSON.stringify({ anime_id: ep.anime_id, anime_slug: ep.anime_slug, episode_id: ep.id, number: ep.number }),
        ]
      );
    });
  }

  return dueRes.rowCount;
}

export function startScheduler() {
  if (!config.schedulerEnabled) return null;
  let lastAnalyticsRun = 0;
  const ANALYTICS_MAINTENANCE_INTERVAL_MS = 15 * 60 * 1000;

  const timer = setInterval(() => {
    publishDueEpisodes().catch((err) => {
      console.error('[scheduler] publishDueEpisodes failed:', err.message);
    });
    const now = Date.now();
    if (now - lastAnalyticsRun >= ANALYTICS_MAINTENANCE_INTERVAL_MS) {
      lastAnalyticsRun = now;
      runAnalyticsMaintenance().catch((err) => {
        console.error('[scheduler] runAnalyticsMaintenance failed:', err.message);
      });
    }
  }, config.schedulerIntervalMs);
  timer.unref();
  return timer;
}

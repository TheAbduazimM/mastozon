import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, withTransaction } from './pool.js';
import { runMigrations } from './migrate.js';

const DEFAULT_GENRES = [
  { slug: 'action', name_ru: 'Экшен', name_uz: 'Jangari', name_en: 'Action' },
  { slug: 'adventure', name_ru: 'Приключения', name_uz: 'Sarguzasht', name_en: 'Adventure' },
  { slug: 'comedy', name_ru: 'Комедия', name_uz: 'Komediya', name_en: 'Comedy' },
  { slug: 'drama', name_ru: 'Драма', name_uz: 'Drama', name_en: 'Drama' },
  { slug: 'fantasy', name_ru: 'Фэнтези', name_uz: 'Fantastika', name_en: 'Fantasy' },
  { slug: 'horror', name_ru: 'Ужасы', name_uz: 'Dahshat', name_en: 'Horror' },
  { slug: 'mystery', name_ru: 'Детектив', name_uz: 'Sirli', name_en: 'Mystery' },
  { slug: 'romance', name_ru: 'Романтика', name_uz: 'Romantika', name_en: 'Romance' },
  { slug: 'sci-fi', name_ru: 'Научная фантастика', name_uz: 'Ilmiy fantastika', name_en: 'Sci-Fi' },
  { slug: 'slice-of-life', name_ru: 'Повседневность', name_uz: 'Kundalik hayot', name_en: 'Slice of Life' },
  { slug: 'sports', name_ru: 'Спорт', name_uz: 'Sport', name_en: 'Sports' },
  { slug: 'thriller', name_ru: 'Триллер', name_uz: 'Triller', name_en: 'Thriller' },
];

const DEFAULT_TAGS = [
  { slug: 'supernatural', name_ru: 'Сверхъестественное', name_uz: "G'ayritabiiy", name_en: 'Supernatural', is_spoiler: false },
  { slug: 'isekai', name_ru: 'Исекай', name_uz: 'Isekay', name_en: 'Isekai', is_spoiler: false },
  { slug: 'school', name_ru: 'Школа', name_uz: 'Maktab', name_en: 'School', is_spoiler: false },
  { slug: 'mecha', name_ru: 'Меха', name_uz: 'Mexa', name_en: 'Mecha', is_spoiler: false },
  { slug: 'psychological', name_ru: 'Психологическое', name_uz: 'Psixologik', name_en: 'Psychological', is_spoiler: false },
  { slug: 'time-loop', name_ru: 'Петля времени', name_uz: 'Vaqt halqasi', name_en: 'Time Loop', is_spoiler: true },
];

const DEFAULT_STUDIOS = [
  { name: 'MAPPA', website_url: 'https://www.mappa.co.jp' },
  { name: 'Madhouse', website_url: 'https://www.madhouse.co.jp' },
  { name: 'Trigger', website_url: 'https://www.st-trigger.co.jp' },
  { name: 'Gainax', website_url: null },
  { name: 'domerica', website_url: 'https://domerica.net' },
];

export async function runSeed() {
  await runMigrations();

  await withTransaction(async (client) => {
    // 1. Seed default Admin account (for initial setup & local dev login)
    const adminRes = await client.query(
      `INSERT INTO users (email, username, display_name, bio, role, profile_complete, profile_completed_at)
       VALUES ('admin@mastazon.ru', 'admin', 'Mastozon Admin', 'Основатель Mastozon', 'admin', true, now())
       ON CONFLICT (lower(email)) WHERE email IS NOT NULL
       DO UPDATE SET role = 'admin'
       RETURNING id`
    );
    const adminId = adminRes.rows[0].id;

    await client.query(
      `INSERT INTO user_settings (user_id, ui_language, theme)
       VALUES ($1, 'ru', 'dark')
       ON CONFLICT (user_id) DO NOTHING`,
      [adminId]
    );

    // 2. Seed genres
    const genreMap = new Map();
    for (const g of DEFAULT_GENRES) {
      const res = await client.query(
        `INSERT INTO genres (slug, name_uz, name_ru, name_en)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (slug) DO UPDATE SET name_ru = EXCLUDED.name_ru, name_en = EXCLUDED.name_en
         RETURNING id, slug`,
        [g.slug, g.name_uz, g.name_ru, g.name_en]
      );
      genreMap.set(g.slug, res.rows[0].id);
    }

    // 3. Seed tags
    const tagMap = new Map();
    for (const t of DEFAULT_TAGS) {
      const res = await client.query(
        `INSERT INTO tags (slug, name_uz, name_ru, name_en, is_spoiler)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (slug) DO UPDATE SET name_ru = EXCLUDED.name_ru, name_en = EXCLUDED.name_en
         RETURNING id, slug`,
        [t.slug, t.name_uz, t.name_ru, t.name_en, t.is_spoiler]
      );
      tagMap.set(t.slug, res.rows[0].id);
    }

    // 4. Seed studios
    const studioMap = new Map();
    for (const s of DEFAULT_STUDIOS) {
      const res = await client.query(
        `INSERT INTO studios (name, website_url)
         VALUES ($1, $2)
         ON CONFLICT (name) DO UPDATE SET website_url = COALESCE(EXCLUDED.website_url, studios.website_url)
         RETURNING id, name`,
        [s.name, s.website_url]
      );
      studioMap.set(s.name, res.rows[0].id);
    }

    // 5. Seed sample published anime so the catalog is immediately alive
    const existingAnime = await client.query('SELECT count(*)::int AS c FROM anime');
    if (existingAnime.rows[0].c === 0) {
      const samples = [
        {
          slug: 'gnosia',
          title: 'Гносия',
          title_original: 'グノーシア',
          title_english: 'Gnosia',
          description:
            'На борту дрейфующего космического корабля скрывается Гносия — враг, принимающий облик человека. Экипаж каждый день голосует, кого отправить в криосон, а главный герой Юри вновь и вновь просыпается в первый день кризиса, пытаясь раскрыть тайну временной петли.',
          poster_url: 'https://images.unsplash.com/photo-1534447677768-be436bb09401?auto=format&fit=crop&w=600&q=80',
          banner_url: 'https://images.unsplash.com/photo-1462331940025-496dfbfc7564?auto=format&fit=crop&w=1600&q=80',
          trailer_url: 'https://www.youtube.com/watch?v=Rm4ipMdFpeA',
          format: 'tv',
          release_status: 'finished',
          dub_status: 'in_progress',
          publication_status: 'published',
          release_year: 2026,
          broadcast_season: 'spring',
          age_rating: 12,
          default_duration_seconds: 1440,
          expected_season_count: 1,
          genres: ['sci-fi', 'mystery', 'thriller'],
          tags: ['psychological', 'time-loop'],
          studios: ['domerica'],
          translations: [
            {
              language: 'uz',
              title: 'Gnosia',
              description:
                "Koinotda suzib yurgan kemada yashiringan Gnosia dushmanini topish uchun ekipaj har kuni ovoz beradi. Bosh qahramon Yuri esa vaqt halqasidan chiqish yo'lini izlaydi.",
            },
            {
              language: 'en',
              title: 'Gnosia',
              description:
                'Aboard a drifting spaceship, shapeshifting Gnosia lurk among the crew while Yuri is trapped in a time loop trying to uncover the truth.',
            },
          ],
          episodes: [
            { number: 1, title: 'Точка отсчёта', duration_seconds: 1440 },
            { number: 2, title: 'Первый подозреваемый', duration_seconds: 1435 },
            { number: 3, title: 'Холодный сон', duration_seconds: 1450 },
          ],
        },
        {
          slug: 'gurren-lagann',
          title: 'Гуррен-Лаганн',
          title_original: '天元突破グレンラガン',
          title_english: 'Gurren Lagann',
          description:
            'Симон и его названый брат Камина живут в подземной деревне, мечтая прорваться на поверхность. Обнаружив древнего меха, они бросают вызов правителям мира и вступают в битву за свободу человечества.',
          poster_url: 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?auto=format&fit=crop&w=600&q=80',
          banner_url: 'https://images.unsplash.com/photo-1451187580459-43490279c0fa?auto=format&fit=crop&w=1600&q=80',
          trailer_url: null,
          format: 'tv',
          release_status: 'finished',
          dub_status: 'finished',
          publication_status: 'published',
          release_year: 2007,
          broadcast_season: 'spring',
          age_rating: 16,
          default_duration_seconds: 1440,
          expected_season_count: 1,
          genres: ['action', 'adventure', 'sci-fi'],
          tags: ['mecha'],
          studios: ['Gainax'],
          translations: [
            {
              language: 'uz',
              title: 'Gurren Lagann',
              description:
                "Yer ostida yashaydigan Simon va uning do'sti Kamina yer yuziga chiqish uchun ulkan robotlar yordamida kurashga otlanishadi.",
            },
          ],
          episodes: [
            { number: 1, title: 'Пронзи небеса своим буром!', duration_seconds: 1440 },
          ],
        },
      ];

      for (const item of samples) {
        const animeRes = await client.query(
          `INSERT INTO anime (
             slug, title, title_original, title_english, description,
             poster_url, banner_url, trailer_url, format, release_status,
             dub_status, publication_status, release_year, broadcast_season,
             age_rating, default_duration_seconds, expected_season_count,
             published_at, created_by
           )
           VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8, $9, $10,
             $11, $12, $13, $14,
             $15, $16, $17,
             now(), $18
           )
           RETURNING id`,
          [
            item.slug,
            item.title,
            item.title_original,
            item.title_english,
            item.description,
            item.poster_url,
            item.banner_url,
            item.trailer_url,
            item.format,
            item.release_status,
            item.dub_status,
            item.publication_status,
            item.release_year,
            item.broadcast_season,
            item.age_rating,
            item.default_duration_seconds,
            item.expected_season_count,
            adminId,
          ]
        );
        const animeId = animeRes.rows[0].id;

        for (const slug of item.genres) {
          const gid = genreMap.get(slug);
          if (gid) {
            await client.query(
              'INSERT INTO anime_genres (anime_id, genre_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
              [animeId, gid]
            );
          }
        }
        for (const slug of item.tags) {
          const tid = tagMap.get(slug);
          if (tid) {
            await client.query(
              'INSERT INTO anime_tags (anime_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
              [animeId, tid]
            );
          }
        }
        for (const name of item.studios) {
          const sid = studioMap.get(name);
          if (sid) {
            await client.query(
              'INSERT INTO anime_studios (anime_id, studio_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
              [animeId, sid]
            );
          }
        }
        for (const tr of item.translations) {
          await client.query(
            `INSERT INTO anime_translations (anime_id, language, title, description)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (anime_id, language) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description`,
            [animeId, tr.language, tr.title, tr.description]
          );
        }

        const seasonRes = await client.query(
          `INSERT INTO seasons (anime_id, number, title, poster_url, release_year, expected_episode_count)
           VALUES ($1, 1, '1 сезон', $2, $3, 12)
           RETURNING id`,
          [animeId, item.poster_url, item.release_year]
        );
        const seasonId = seasonRes.rows[0].id;

        for (const ep of item.episodes) {
          const epRes = await client.query(
            `INSERT INTO episodes (season_id, anime_id, number, title, duration_seconds, publication_status, published_at)
             VALUES ($1, $2, $3, $4, $5, 'published', now())
             RETURNING id`,
            [seasonId, animeId, ep.number, ep.title, ep.duration_seconds]
          );
          const epId = epRes.rows[0].id;

          await client.query(
            `INSERT INTO episode_sources (episode_id, protocol, url, source_name, height, is_default)
             VALUES ($1, 'mp4', 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4', 'main', 1080, true)`,
            [epId]
          );

          await client.query(
            `INSERT INTO episode_markers (episode_id, kind, start_seconds, end_seconds)
             VALUES ($1, 'intro', 10, 95), ($1, 'outro', 550, 596)
             ON CONFLICT (episode_id, kind) DO NOTHING`,
            [epId]
          );
        }
      }
    }
  });
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  runSeed()
    .then(async () => {
      console.log('[seed] database seeded successfully.');
      await pool.end();
    })
    .catch(async (err) => {
      console.error('[seed] error:', err);
      await pool.end();
      process.exit(1);
    });
}

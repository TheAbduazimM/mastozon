import { config } from '../config.js';
import { ApiError } from '../middleware/errorHandler.js';

export async function aiAutofillAnime({ title, titleOriginal, slug, availableGenres = [], availableTags = [] }) {
  if (!config.geminiApiKey) {
    throw new ApiError(
      503,
      'AI_NOT_CONFIGURED',
      'GEMINI_API_KEY is not configured on this server'
    );
  }

  const queryTitle = title || titleOriginal || slug;
  if (!queryTitle) {
    throw new ApiError(400, 'TITLE_REQUIRED', 'Provide title, title_original, or slug for AI autofill');
  }

  const prompt = [
    `You are an anime catalog metadata assistant for ${config.brandName}.`,
    `Given the anime hint: title="${title || ''}", title_original="${titleOriginal || ''}", slug="${slug || ''}".`,
    `Return ONLY valid JSON with these exact keys:`,
    `{`,
    `  "title": "Russian title",`,
    `  "title_original": "Japanese/original title",`,
    `  "title_english": "English title",`,
    `  "slug": "lowercase-latin-slug",`,
    `  "description": "Concise 2-4 sentence synopsis in Russian (no spoilers)",`,
    `  "description_uz": "Concise 2-4 sentence synopsis in Uzbek Latin",`,
    `  "description_en": "Concise 2-4 sentence synopsis in English",`,
    `  "format": "tv|movie|ova|ona|special",`,
    `  "release_status": "announced|airing|finished|hiatus|cancelled",`,
    `  "release_year": 2024,`,
    `  "broadcast_season": "winter|spring|summer|autumn|null",`,
    `  "country_code": "JP",`,
    `  "age_rating": 12,`,
    `  "default_duration_seconds": 1440,`,
    `  "expected_season_count": 1,`,
    `  "genre_slugs": ["matching slugs from available list"],`,
    `  "tag_slugs": ["matching slugs from available list"]`,
    `}`,
    `Available genre slugs: ${availableGenres.map((g) => g.slug).join(', ')}`,
    `Available tag slugs: ${availableTags.map((t) => t.slug).join(', ')}`,
  ].join('\n');

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    config.geminiModel
  )}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!resp.ok) {
    const txt = await resp.text().catch(() => '');
    throw new ApiError(502, 'AI_UPSTREAM_ERROR', 'Gemini AI request failed', { status: resp.status, body: txt.slice(0, 300) });
  }

  const data = await resp.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    throw new ApiError(502, 'AI_EMPTY_RESPONSE', 'Gemini returned an empty response');
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ApiError(502, 'AI_PARSE_ERROR', 'Gemini returned invalid JSON');
  }

  const genreBySlug = new Map(availableGenres.map((g) => [g.slug, g.id]));
  const tagBySlug = new Map(availableTags.map((t) => [t.slug, t.id]));

  return {
    title: parsed.title || title || null,
    title_original: parsed.title_original || titleOriginal || null,
    title_english: parsed.title_english || null,
    slug: parsed.slug || slug || null,
    description: parsed.description || '',
    translations: {
      uz: parsed.description_uz ? { title: parsed.title_english || parsed.title || title, description: parsed.description_uz } : null,
      en: parsed.description_en ? { title: parsed.title_english || parsed.title || title, description: parsed.description_en } : null,
    },
    format: ['tv', 'movie', 'ova', 'ona', 'special'].includes(parsed.format) ? parsed.format : 'tv',
    release_status: ['announced', 'airing', 'finished', 'hiatus', 'cancelled'].includes(parsed.release_status)
      ? parsed.release_status
      : 'finished',
    release_year: Number.isInteger(parsed.release_year) ? parsed.release_year : null,
    broadcast_season: ['winter', 'spring', 'summer', 'autumn'].includes(parsed.broadcast_season)
      ? parsed.broadcast_season
      : null,
    country_code: typeof parsed.country_code === 'string' && /^[A-Z]{2}$/.test(parsed.country_code) ? parsed.country_code : 'JP',
    age_rating: [0, 6, 12, 16, 18].includes(parsed.age_rating) ? parsed.age_rating : 12,
    default_duration_seconds: Number.isInteger(parsed.default_duration_seconds) ? parsed.default_duration_seconds : 1440,
    expected_season_count: Number.isInteger(parsed.expected_season_count) ? parsed.expected_season_count : 1,
    genre_ids: Array.isArray(parsed.genre_slugs)
      ? parsed.genre_slugs.map((s) => genreBySlug.get(s)).filter(Boolean)
      : [],
    tag_ids: Array.isArray(parsed.tag_slugs)
      ? parsed.tag_slugs.map((s) => tagBySlug.get(s)).filter(Boolean)
      : [],
  };
}

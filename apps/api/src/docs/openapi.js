import { config } from '../config.js';

const stdResponses = (successCode = '200', description = 'OK') => ({
  [successCode]: { description },
  400: { description: 'Validation error' },
  401: { description: 'Unauthorized' },
  403: { description: 'Forbidden' },
  404: { description: 'Not found' },
  409: { description: 'Conflict' },
});

const bearer = [{ bearerAuth: [] }];

function op(tag, summary, { auth = false, params = [], body = null, status = '200', multipart = false } = {}) {
  const out = {
    tags: [tag],
    summary,
    responses: stdResponses(status),
  };
  if (auth) out.security = bearer;
  if (params.length > 0) out.parameters = params;
  if (body) {
    out.requestBody = {
      required: true,
      content: {
        [multipart ? 'multipart/form-data' : 'application/json']: { schema: body },
      },
    };
  }
  return out;
}

const pPath = (name, schema = { type: 'string' }) => ({ name, in: 'path', required: true, schema });
const pQuery = (name, schema = { type: 'string' }) => ({ name, in: 'query', required: false, schema });
const pageParams = [
  pQuery('page', { type: 'integer', minimum: 1 }),
  pQuery('limit', { type: 'integer', minimum: 1, maximum: 100 }),
];

export function buildOpenApiSpec() {
  return {
    openapi: '3.1.0',
    info: {
      title: `${config.brandName} API`,
      version: '1.1.0',
      description: `JSON API для собственной озвучки ${config.brandName}. Поля используют snake_case. Access token — Bearer; refresh token — HttpOnly cookie. Поддержка входа через Google, Яндекс ID и Telegram.`,
    },
    servers: [
      { url: config.apiPublicUrl, description: 'Active API server' },
      { url: 'https://api.mastozon.by', description: 'Production (api.mastozon.by)' },
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
    },
    paths: {
      // === Авторизация ===
      '/api/v1/auth/challenge': {
        get: op('Авторизация', 'Получить CSRF token и nonce для Google/Яндекс/Telegram'),
      },
      '/api/v1/auth/google': {
        post: op('Авторизация', 'Войти через Google Identity Services', {
          body: { type: 'object', required: ['credential', 'csrf_token'], properties: { credential: { type: 'string' }, csrf_token: { type: 'string' } } },
        }),
      },
      '/api/v1/auth/yandex/start': {
        get: op('Авторизация', 'Начать OAuth-авторизацию через Яндекс ID (редирект)', { params: [pQuery('return_to')] }),
      },
      '/api/v1/auth/yandex/callback': {
        get: op('Авторизация', 'Callback Яндекс ID OAuth 2.0', { params: [pQuery('code'), pQuery('state')] }),
      },
      '/api/v1/auth/yandex': {
        post: op('Авторизация', 'Войти через Яндекс ID (обмен code или access_token)', {
          body: { type: 'object', required: ['csrf_token'], properties: { code: { type: 'string' }, access_token: { type: 'string' }, csrf_token: { type: 'string' } } },
        }),
      },
      '/api/v1/auth/telegram/start': {
        get: op('Авторизация', 'Начать вход через Telegram OpenID Connect (oauth.telegram.org)', { params: [pQuery('return_to')] }),
      },
      '/api/v1/auth/telegram/callback': {
        get: op('Авторизация', 'Callback Telegram OpenID Connect (oauth.telegram.org)', { params: [pQuery('code'), pQuery('state')] }),
      },
      '/api/v1/auth/telegram': {
        post: op('Авторизация', 'Войти через Telegram Login Widget', {
          body: { type: 'object', required: ['id', 'auth_date', 'hash'], properties: { id: { type: 'integer' }, first_name: { type: 'string' }, last_name: { type: 'string' }, username: { type: 'string' }, photo_url: { type: 'string' }, auth_date: { type: 'integer' }, hash: { type: 'string' }, csrf_token: { type: 'string' } } },
        }),
      },
      '/api/v1/auth/refresh': { post: op('Авторизация', 'Обновить access token через HttpOnly refresh cookie') },
      '/api/v1/auth/logout': { post: op('Авторизация', 'Выйти из текущей сессии') },
      '/api/v1/auth/logout-all': { post: op('Авторизация', 'Завершить все свои сессии', { auth: true }) },

      // === Пользователи ===
      '/api/v1/users/me': {
        get: op('Пользователи', 'Мой профиль', { auth: true }),
        patch: op('Пользователи', 'Заполнить или изменить профиль', {
          auth: true,
          body: { type: 'object', properties: { username: { type: 'string' }, display_name: { type: 'string' }, bio: { type: ['string', 'null'] }, avatar_url: { type: ['string', 'null'] } } },
        }),
      },
      '/api/v1/users/me/telegram/link': {
        post: op('Пользователи', 'Начать привязку Telegram', { auth: true }),
        delete: op('Пользователи', 'Отвязать Telegram', { auth: true }),
      },
      '/api/v1/users/me/yandex/link': {
        post: op('Пользователи', 'Начать привязку Яндекс ID', { auth: true }),
        delete: op('Пользователи', 'Отвязать Яндекс ID', { auth: true }),
      },
      '/api/v1/users/me/avatar': {
        post: op('Пользователи', 'Загрузить PNG/JPEG/WebP аватар', {
          auth: true,
          multipart: true,
          body: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' } } },
        }),
      },
      '/api/v1/users/me/settings': {
        get: op('Пользователи', 'Мои настройки', { auth: true }),
        patch: op('Пользователи', 'Изменить настройки', {
          auth: true,
          body: { type: 'object', properties: { ui_language: { type: 'string' }, theme: { type: 'string', enum: ['dark', 'light', 'system'] }, autoplay_next: { type: 'boolean' }, skip_intro: { type: 'boolean' }, preferred_quality: { type: 'integer' }, list_visibility: { type: 'string', enum: ['private', 'public'] }, notify_new_episodes: { type: 'boolean' } } },
        }),
      },
      '/api/v1/users/me/anime': {
        get: op('Пользователи', 'Мои списки, сохранения и лайки', {
          auth: true,
          params: [...pageParams, pQuery('status'), pQuery('saved'), pQuery('liked')],
        }),
      },
      '/api/v1/users/me/anime/{id}': {
        put: op('Пользователи', 'Изменить статус/сохранение/лайк/оценку аниме', {
          auth: true,
          params: [pPath('id')],
          body: { type: 'object', properties: { status: { type: ['string', 'null'] }, is_saved: { type: 'boolean' }, is_liked: { type: 'boolean' }, score: { type: ['integer', 'null'] }, notes: { type: ['string', 'null'] }, started_on: { type: ['string', 'null'] }, completed_on: { type: ['string', 'null'] } } },
        }),
        delete: op('Пользователи', 'Удалить тайтл из моего списка; историю сохранить', { auth: true, params: [pPath('id')] }),
      },
      '/api/v1/users/me/history': {
        get: op('Пользователи', 'История по последнему просмотру каждой серии', { auth: true, params: pageParams }),
      },
      '/api/v1/users/me/progress/{id}': {
        get: op('Пользователи', 'Мой прогресс конкретной серии', { auth: true, params: [pPath('id')] }),
        put: op('Пользователи', 'Сохранить позицию плеера и просмотр серии', {
          auth: true,
          params: [pPath('id')],
          body: { type: 'object', required: ['position_seconds'], properties: { position_seconds: { type: 'integer' }, duration_seconds: { type: 'integer' }, completed: { type: 'boolean' } } },
        }),
      },
      '/api/v1/users/me/sessions': { get: op('Пользователи', 'Мои активные сессии без токенов', { auth: true }) },
      '/api/v1/users/me/sessions/{id}': { delete: op('Пользователи', 'Отозвать одну свою сессию', { auth: true, params: [pPath('id')] }) },
      '/api/v1/users/me/notifications': {
        get: op('Пользователи', 'Мои уведомления', { auth: true, params: [...pageParams, pQuery('unread')] }),
      },
      '/api/v1/users/me/notifications/read-all': { post: op('Пользователи', 'Прочитать все свои уведомления', { auth: true }) },
      '/api/v1/users/me/notifications/{id}/read': { post: op('Пользователи', 'Прочитать одно своё уведомление', { auth: true, params: [pPath('id')] }) },
      '/api/v1/users/{username}': { get: op('Пользователи', 'Публичный профиль без email', { params: [pPath('username')] }) },
      '/api/v1/users/{username}/anime': {
        get: op('Пользователи', 'Публичный список, если владелец разрешил', {
          params: [pPath('username'), ...pageParams, pQuery('status'), pQuery('saved'), pQuery('liked')],
        }),
      },

      // === Каталог ===
      '/api/v1/anime': {
        get: op('Каталог', 'Каталог с поиском, фильтрами и пагинацией', {
          params: [...pageParams, pQuery('q'), pQuery('genre'), pQuery('tag'), pQuery('format'), pQuery('year', { type: 'integer' }), pQuery('release_status'), pQuery('dub_status'), pQuery('sort')],
        }),
      },
      '/api/v1/genres': { get: op('Каталог', 'Справочник жанров') },
      '/api/v1/tags': { get: op('Каталог', 'Справочник тематических тегов') },
      '/api/v1/studios': { get: op('Каталог', 'Студии оригинальной анимации') },
      '/api/v1/anime/{key}': { get: op('Каталог', 'Карточка аниме по UUID или slug', { params: [pPath('key')] }) },
      '/api/v1/anime/{key}/seasons': { get: op('Каталог', 'Сезоны и количество доступных серий', { params: [pPath('key')] }) },
      '/api/v1/seasons/{id}/episodes': { get: op('Каталог', 'Опубликованные серии сезона', { params: [pPath('id')] }) },
      '/api/v1/episodes/{id}': { get: op('Каталог', 'Серия, видео, субтитры и интервалы пропуска', { params: [pPath('id')] }) },

      // === Администрирование ===
      '/api/v1/admin/anime': {
        get: op('Администрирование', 'Все тайтлы, включая черновики', { auth: true, params: [...pageParams, pQuery('publication_status'), pQuery('q')] }),
        post: op('Администрирование', 'Создать тайтл', { auth: true, status: '201', body: { type: 'object', required: ['slug', 'title'] } }),
      },
      '/api/v1/admin/anime/{id}': {
        get: op('Администрирование', 'Административная карточка тайтла', { auth: true, params: [pPath('id')] }),
        patch: op('Администрирование', 'Изменить или опубликовать тайтл', { auth: true, params: [pPath('id')], body: { type: 'object' } }),
        delete: op('Администрирование', 'Архивировать тайтл с сохранением истории', { auth: true, params: [pPath('id')] }),
      },
      '/api/v1/admin/anime/{id}/taxonomy': { put: op('Администрирование', 'Заменить жанры, теги или студии тайтла', { auth: true, params: [pPath('id')], body: { type: 'object' } }) },
      '/api/v1/admin/anime/{id}/translations/{language}': {
        put: op('Администрирование', 'Добавить перевод названия и описания', { auth: true, params: [pPath('id'), pPath('language')], body: { type: 'object' } }),
        delete: op('Панель управления', 'Удалить перевод тайтла', { auth: true, params: [pPath('id'), pPath('language')] }),
      },
      '/api/v1/admin/anime/{id}/external-ids': { put: op('Администрирование', 'Сохранить ID AniList/MyAnimeList', { auth: true, params: [pPath('id')], body: { type: 'object' } }) },
      '/api/v1/admin/anime/{id}/external-ids/{provider}': { delete: op('Панель управления', 'Удалить внешний ID', { auth: true, params: [pPath('id'), pPath('provider')] }) },
      '/api/v1/admin/anime/{id}/relations': {
        post: op('Администрирование', 'Связать два тайтла', { auth: true, params: [pPath('id')], body: { type: 'object' } }),
        delete: op('Панель управления', 'Удалить связь тайтлов', { auth: true, params: [pPath('id')], body: { type: 'object' } }),
      },
      '/api/v1/admin/anime/{id}/seasons': {
        get: op('Администрирование', 'Все сезоны тайтла', { auth: true, params: [pPath('id')] }),
        post: op('Администрирование', 'Создать сезон', { auth: true, status: '201', params: [pPath('id')], body: { type: 'object' } }),
      },
      '/api/v1/admin/seasons/{id}': {
        patch: op('Администрирование', 'Изменить сезон', { auth: true, params: [pPath('id')], body: { type: 'object' } }),
        delete: op('Администрирование', 'Удалить пустой сезон', { auth: true, params: [pPath('id')] }),
      },
      '/api/v1/admin/seasons/{id}/episodes': {
        get: op('Администрирование', 'Все серии сезона, включая черновики', { auth: true, params: [pPath('id')] }),
        post: op('Администрирование', 'Создать черновик серии', { auth: true, status: '201', params: [pPath('id')], body: { type: 'object' } }),
      },
      '/api/v1/admin/episodes/{id}': {
        get: op('Администрирование', 'Серия с административными данными видео', { auth: true, params: [pPath('id')] }),
        patch: op('Администрирование', 'Изменить, опубликовать или запланировать серию', { auth: true, params: [pPath('id')], body: { type: 'object' } }),
        delete: op('Администрирование', 'Архивировать серию с сохранением истории', { auth: true, params: [pPath('id')] }),
      },
      '/api/v1/admin/episodes/{id}/sources': { post: op('Администрирование', `Добавить прямую ссылку MP4/HLS/DASH одной озвучки ${config.brandName}`, { auth: true, status: '201', params: [pPath('id')], body: { type: 'object' } }) },
      '/api/v1/admin/episodes/{id}/upload': { post: op('Администрирование', 'Загрузить MP4 на диск сервера', { auth: true, status: '201', multipart: true, params: [pPath('id')], body: { type: 'object', properties: { file: { type: 'string', format: 'binary' }, height: { type: 'integer' }, source_name: { type: 'string' } } } }) },
      '/api/v1/admin/episodes/{id}/upload-hls': { post: op('Администрирование', 'Загрузить видео и поставить в очередь HLS ABR транскодирования (1080p–240p, 202 Accepted)', { auth: true, status: '202', multipart: true, params: [pPath('id')], body: { type: 'object', properties: { file: { type: 'string', format: 'binary' }, source_name: { type: 'string' }, delete_source_after: { type: 'boolean' } } } }) },
      '/api/v1/admin/transcode-jobs': { get: op('Администрирование', 'Очередь и история HLS транскодирования', { auth: true, params: [...pageParams, pQuery('episode_id'), pQuery('status')] }) },
      '/api/v1/admin/transcode-jobs/{id}': { get: op('Администрирование', 'Статус и прогресс задачи HLS транскодирования', { auth: true, params: [pPath('id')] }) },
      '/api/v1/admin/transcode-jobs/{id}/retry': { post: op('Администрирование', 'Повторно запустить упавшую задачу HLS транскодирования', { auth: true, status: '202', params: [pPath('id')] }) },
      '/api/v1/admin/sources/{id}': {
        patch: op('Панель управления', 'Изменить источник или выбрать его основным', { auth: true, params: [pPath('id')], body: { type: 'object' } }),
        delete: op('Администрирование', 'Удалить источник видео из серии', { auth: true, params: [pPath('id')] }),
      },
      '/api/v1/admin/sources/{id}/preview': { get: op('Панель управления', 'Получить ссылку для предпросмотра видео на 5 минут', { auth: true, params: [pPath('id')] }) },
      '/api/v1/admin/episodes/{id}/subtitles': { post: op('Администрирование', 'Добавить файл субтитров по ссылке', { auth: true, status: '201', params: [pPath('id')], body: { type: 'object' } }) },
      '/api/v1/admin/subtitles/{id}': { delete: op('Администрирование', 'Удалить субтитры', { auth: true, params: [pPath('id')] }) },
      '/api/v1/admin/episodes/{id}/markers/{kind}': {
        put: op('Администрирование', 'Сохранить интервал пропуска', { auth: true, params: [pPath('id'), pPath('kind', { type: 'string', enum: ['intro', 'outro', 'recap'] })], body: { type: 'object' } }),
        delete: op('Администрирование', 'Удалить интервал пропуска', { auth: true, params: [pPath('id'), pPath('kind', { type: 'string', enum: ['intro', 'outro', 'recap'] })] }),
      },
      '/api/v1/admin/genres': { post: op('Администрирование', 'Добавить запись в genres', { auth: true, status: '201', body: { type: 'object' } }) },
      '/api/v1/admin/genres/{id}': {
        patch: op('Администрирование', 'Изменить запись genres', { auth: true, params: [pPath('id')], body: { type: 'object' } }),
        delete: op('Панель управления', 'Удалить genres и связи с тайтлами', { auth: true, params: [pPath('id')] }),
      },
      '/api/v1/admin/tags': { post: op('Администрирование', 'Добавить запись в tags', { auth: true, status: '201', body: { type: 'object' } }) },
      '/api/v1/admin/tags/{id}': {
        patch: op('Администрирование', 'Изменить запись tags', { auth: true, params: [pPath('id')], body: { type: 'object' } }),
        delete: op('Панель управления', 'Удалить tags и связи с тайтлами', { auth: true, params: [pPath('id')] }),
      },
      '/api/v1/admin/studios': { post: op('Администрирование', 'Добавить запись в studios', { auth: true, status: '201', body: { type: 'object' } }) },
      '/api/v1/admin/studios/{id}': {
        patch: op('Администрирование', 'Изменить запись studios', { auth: true, params: [pPath('id')], body: { type: 'object' } }),
        delete: op('Панель управления', 'Удалить studios и связи с тайтлами', { auth: true, params: [pPath('id')] }),
      },
      '/api/v1/admin/users': { get: op('Администрирование', 'Пользователи для администратора', { auth: true, params: [...pageParams, pQuery('q'), pQuery('role'), pQuery('is_banned')] }) },
      '/api/v1/admin/users/{id}': { patch: op('Администрирование', 'Изменить роль или блокировку пользователя', { auth: true, params: [pPath('id')], body: { type: 'object' } }) },
      '/api/v1/admin/audit': { get: op('Администрирование', 'Журнал действий администраторов', { auth: true, params: pageParams }) },
      '/api/v1/admin/ai-autofill': { post: op('Администрирование', 'Заполнить метаданные аниме с помощью Gemini AI', { auth: true, body: { type: 'object' } }) },

      // === Панель управления ===
      '/api/v1/admin/client-config': { get: op('Панель управления', 'Публичные параметры входа и загрузки') },
      '/api/v1/admin/overview': { get: op('Панель управления', 'Сводка панели с учётом роли', { auth: true }) },
      '/api/v1/admin/comments': { get: op('Панель управления', 'Все комментарии с автором и контекстом', { auth: true, params: [...pageParams, pQuery('q'), pQuery('moderation_status'), pQuery('anime_id'), pQuery('user_id')] }) },
      '/api/v1/admin/comments/{id}': {
        get: op('Панель управления', 'Комментарий для обработки жалобы', { auth: true, params: [pPath('id')] }),
        patch: op('Комментарии и жалобы', 'Модерировать комментарий', { auth: true, params: [pPath('id')], body: { type: 'object' } }),
        delete: op('Панель управления', 'Удалить любой комментарий с записью причины', { auth: true, params: [pPath('id')], body: { type: 'object', required: ['reason'] } }),
      },
      '/api/v1/admin/images': { post: op('Панель управления', 'Загрузить постер, баннер или превью PNG/JPEG/WebP', { auth: true, status: '201', multipart: true, body: { type: 'object', properties: { file: { type: 'string', format: 'binary' } } } }) },
      '/api/v1/admin/anime/{id}/permanent': { delete: op('Панель управления', 'Безвозвратно удалить anime с дочерними записями', { auth: true, params: [pPath('id')], body: { type: 'object', required: ['confirm'] } }) },
      '/api/v1/admin/seasons/{id}/permanent': { delete: op('Панель управления', 'Безвозвратно удалить seasons с дочерними записями', { auth: true, params: [pPath('id')], body: { type: 'object', required: ['confirm'] } }) },
      '/api/v1/admin/episodes/{id}/permanent': { delete: op('Панель управления', 'Безвозвратно удалить episodes с дочерними записями', { auth: true, params: [pPath('id')], body: { type: 'object', required: ['confirm'] } }) },

      // === Комментарии и жалобы ===
      '/api/v1/anime/{id}/comments': {
        get: op('Комментарии и жалобы', 'Комментарии к anime', { params: [pPath('id'), ...pageParams] }),
        post: op('Комментарии и жалобы', 'Написать комментарий к anime', { auth: true, status: '201', params: [pPath('id')], body: { type: 'object', required: ['body'] } }),
      },
      '/api/v1/episodes/{id}/comments': {
        get: op('Комментарии и жалобы', 'Комментарии к episodes', { params: [pPath('id'), ...pageParams] }),
        post: op('Комментарии и жалобы', 'Написать комментарий к episodes', { auth: true, status: '201', params: [pPath('id')], body: { type: 'object', required: ['body'] } }),
      },
      '/api/v1/comments/{id}': { delete: op('Комментарии и жалобы', 'Удалить свой комментарий', { auth: true, params: [pPath('id')] }) },
      '/api/v1/reports': { post: op('Комментарии и жалобы', 'Сообщить о проблеме с тайтлом, серией или комментарием', { auth: true, status: '201', body: { type: 'object', required: ['reason'] } }) },
      '/api/v1/admin/reports': { get: op('Комментарии и жалобы', 'Очередь жалоб', { auth: true, params: [...pageParams, pQuery('status')] }) },
      '/api/v1/admin/reports/{id}': { patch: op('Комментарии и жалобы', 'Обработать жалобу', { auth: true, params: [pPath('id')], body: { type: 'object', required: ['status'] } }) },
    },
  };
}

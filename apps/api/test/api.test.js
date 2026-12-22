import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { createApp } from '../src/app.js';
import { buildOpenApiSpec } from '../src/docs/openapi.js';
import { verifyTelegramLoginPayload, buildYandexAuthorizeUrl } from '../src/services/authProviders.js';
import { buildFfmpegHlsArgs, HLS_RENDITIONS, selectRenditions } from '../src/services/hlsTranscoderService.js';
import { detectImageFormat, MEDIA_SUBDIRS } from '../src/services/mediaService.js';
import { signAccessToken, verifyAccessToken, signPreviewToken, verifyPreviewToken } from '../src/services/tokenService.js';

test('OpenAPI 3.1.0 spec exposes all FEMUTSU endpoints plus Yandex and Telegram auth', () => {
  const spec = buildOpenApiSpec();
  assert.equal(spec.openapi, '3.1.0');
  const paths = Object.keys(spec.paths);
  assert.ok(paths.length >= 73, `Expected >= 73 paths, got ${paths.length}`);

  // Verify critical endpoints exist
  const required = [
    ['get', '/api/v1/auth/challenge'],
    ['post', '/api/v1/auth/google'],
    ['get', '/api/v1/auth/yandex/start'],
    ['get', '/api/v1/auth/yandex/callback'],
    ['post', '/api/v1/auth/yandex'],
    ['get', '/api/v1/auth/telegram/start'],
    ['get', '/api/v1/auth/telegram/callback'],
    ['post', '/api/v1/auth/telegram'],
    ['post', '/api/v1/auth/refresh'],
    ['post', '/api/v1/auth/logout'],
    ['post', '/api/v1/auth/logout-all'],
    ['get', '/api/v1/users/me'],
    ['patch', '/api/v1/users/me'],
    ['post', '/api/v1/users/me/telegram/link'],
    ['delete', '/api/v1/users/me/telegram/link'],
    ['post', '/api/v1/users/me/avatar'],
    ['get', '/api/v1/users/me/settings'],
    ['patch', '/api/v1/users/me/settings'],
    ['get', '/api/v1/users/me/anime'],
    ['put', '/api/v1/users/me/anime/{id}'],
    ['delete', '/api/v1/users/me/anime/{id}'],
    ['get', '/api/v1/users/me/history'],
    ['get', '/api/v1/users/me/progress/{id}'],
    ['put', '/api/v1/users/me/progress/{id}'],
    ['get', '/api/v1/users/me/sessions'],
    ['delete', '/api/v1/users/me/sessions/{id}'],
    ['get', '/api/v1/users/me/notifications'],
    ['post', '/api/v1/users/me/notifications/read-all'],
    ['post', '/api/v1/users/me/notifications/{id}/read'],
    ['get', '/api/v1/users/{username}'],
    ['get', '/api/v1/users/{username}/anime'],
    ['get', '/api/v1/anime'],
    ['get', '/api/v1/genres'],
    ['get', '/api/v1/tags'],
    ['get', '/api/v1/studios'],
    ['get', '/api/v1/anime/{key}'],
    ['get', '/api/v1/anime/{key}/seasons'],
    ['get', '/api/v1/seasons/{id}/episodes'],
    ['get', '/api/v1/episodes/{id}'],
    ['get', '/api/v1/admin/client-config'],
    ['get', '/api/v1/admin/overview'],
    ['post', '/api/v1/admin/ai-autofill'],
    ['post', '/api/v1/admin/episodes/{id}/upload'],
    ['post', '/api/v1/admin/episodes/{id}/upload-hls'],
    ['get', '/api/v1/admin/transcode-jobs'],
    ['get', '/api/v1/admin/transcode-jobs/{id}'],
    ['post', '/api/v1/admin/transcode-jobs/{id}/retry'],
    ['get', '/api/v1/admin/sources/{id}/preview'],
    ['delete', '/api/v1/admin/anime/{id}/permanent'],
    ['post', '/api/v1/reports'],
    ['get', '/api/v1/admin/reports'],
    ['patch', '/api/v1/admin/reports/{id}'],
  ];

  for (const [method, p] of required) {
    assert.ok(spec.paths[p]?.[method], `Missing OpenAPI operation ${method.toUpperCase()} ${p}`);
  }
});

test('Access JWT and 5-minute preview JWT round-trip with expected claims', () => {
  const userId = '01955555-5555-7555-8555-555555555555';
  const sessionId = '01955555-5555-7555-8555-666666666666';
  const token = signAccessToken({ userId, sessionId });
  const verified = verifyAccessToken(token);
  assert.equal(verified.userId, userId);
  assert.equal(verified.sessionId, sessionId);

  const sourceId = '01955555-5555-7555-8555-777777777777';
  const pTok = signPreviewToken(sourceId);
  assert.equal(verifyPreviewToken(pTok), sourceId);
});

test('Telegram Login Widget HMAC-SHA256 verification accepts valid signatures and rejects tampered data', () => {
  const botToken = '123456:TEST_BOT_SECRET_TOKEN';
  const payload = {
    id: 987654321,
    first_name: 'Abduazim',
    username: 'mastazon_user',
    auth_date: Math.floor(Date.now() / 1000),
  };
  const dataCheckString = Object.keys(payload)
    .sort()
    .map((k) => `${k}=${payload[k]}`)
    .join('\n');
  const secretKey = crypto.createHash('sha256').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  const verified = verifyTelegramLoginPayload({ ...payload, hash }, botToken);
  assert.equal(verified.provider, 'telegram');
  assert.equal(verified.telegramId, '987654321');
  assert.equal(verified.telegramUsername, 'mastazon_user');

  assert.throws(
    () => verifyTelegramLoginPayload({ ...payload, username: 'spoofed', hash }, botToken),
    /Invalid Telegram signature/
  );
});

test('Image magic-byte detector validates PNG/JPEG/WebP and rejects spoofed files', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const webp = Buffer.from('RIFF1234WEBP', 'ascii');
  const fake = Buffer.from('<html>not an image</html>', 'utf8');

  assert.equal(detectImageFormat(png)?.ext, 'png');
  assert.equal(detectImageFormat(jpg)?.ext, 'jpg');
  assert.equal(detectImageFormat(webp)?.ext, 'webp');
  assert.equal(detectImageFormat(fake), null);
});

test('Express HTTP server serves /openapi.json, /docs, /api/v1/admin/client-config, and enforces auth', async () => {
  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const specResp = await fetch(`${base}/openapi.json`);
    assert.equal(specResp.status, 200);
    const specJson = await specResp.json();
    assert.equal(specJson.openapi, '3.1.0');

    const cfgResp = await fetch(`${base}/api/v1/admin/client-config`);
    assert.equal(cfgResp.status, 200);
    const cfgJson = await cfgResp.json();
    assert.equal(cfgJson.data.brand_name, 'MASTOZON');
    assert.equal(cfgJson.data.max_image_bytes, 10485760);
    assert.equal(cfgJson.data.max_video_bytes, 2147483648);

    // Unauthenticated protected route must return 401 with { error: { code, message } }
    const unauthResp = await fetch(`${base}/api/v1/users/me`);
    assert.equal(unauthResp.status, 401);
    const unauthJson = await unauthResp.json();
    assert.equal(unauthJson.error.code, 'UNAUTHORIZED');

    // Unknown route returns 404 with { error: { code, message } }
    const notFoundResp = await fetch(`${base}/api/v1/does-not-exist`);
    assert.equal(notFoundResp.status, 404);
    const notFoundJson = await notFoundResp.json();
    assert.equal(notFoundJson.error.code, 'NOT_FOUND');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Yandex OAuth authorize URL requires client_id when unconfigured', () => {
  assert.throws(() => buildYandexAuthorizeUrl({ state: 'test' }), /Yandex ID is not configured/);
});

test('FFmpeg single-pass HLS ABR args generate 1080p..240p, 6s aligned keyframes, and var_stream_map', () => {
  assert.deepEqual(
    selectRenditions(1080).map((r) => r.name),
    ['1080p', '720p', '480p', '360p', '240p']
  );
  assert.deepEqual(
    selectRenditions(720).map((r) => r.name),
    ['720p', '480p', '360p', '240p']
  );

  const argsWithAudio = buildFfmpegHlsArgs({
    inputPath: '/tmp/ep1.mp4',
    renditions: HLS_RENDITIONS,
    hasAudio: true,
    segmentSeconds: 6,
    preset: 'medium',
  });

  const fcIdx = argsWithAudio.indexOf('-filter_complex');
  assert.ok(fcIdx > -1);
  assert.ok(argsWithAudio[fcIdx + 1].includes('split=5'));
  assert.ok(argsWithAudio[fcIdx + 1].includes('scale=w=-2:h=1080:flags=lanczos,format=yuv420p'));
  assert.ok(argsWithAudio[fcIdx + 1].includes('scale=w=-2:h=240:flags=lanczos,format=yuv420p'));

  const vsmIdx = argsWithAudio.indexOf('-var_stream_map');
  assert.equal(
    argsWithAudio[vsmIdx + 1],
    'v:0,a:0,name:1080p v:1,a:1,name:720p v:2,a:2,name:480p v:3,a:3,name:360p v:4,a:4,name:240p'
  );
  assert.equal(argsWithAudio[argsWithAudio.indexOf('-hls_time') + 1], '6');
  assert.equal(argsWithAudio[argsWithAudio.indexOf('-master_pl_name') + 1], 'master.m3u8');
  assert.equal(argsWithAudio[argsWithAudio.indexOf('-force_key_frames') + 1], 'expr:gte(t,n_forced*6)');

  // Silent video (no audio stream) omits audio mapping
  const argsNoAudio = buildFfmpegHlsArgs({
    inputPath: '/tmp/silent.mp4',
    renditions: HLS_RENDITIONS.slice(-2),
    hasAudio: false,
  });
  assert.equal(
    argsNoAudio[argsNoAudio.indexOf('-var_stream_map') + 1],
    'v:0,name:360p v:1,name:240p'
  );
});

test('Express /media/hls serves .m3u8 and .ts with exact MIME types, cache headers, and path traversal protection', async () => {
  const jobId = crypto.randomUUID();
  const jobDir = path.join(MEDIA_SUBDIRS.hls, jobId);
  await fsp.mkdir(path.join(jobDir, '1080p'), { recursive: true });
  await fsp.writeFile(path.join(jobDir, 'master.m3u8'), '#EXTM3U\n#EXT-X-VERSION:3\n', 'utf8');
  await fsp.writeFile(path.join(jobDir, '1080p', 'seg_0000.ts'), Buffer.from([0x47, 0x40, 0x00, 0x10]));

  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const m3u8 = await fetch(`${base}/media/hls/${jobId}/master.m3u8`);
    assert.equal(m3u8.status, 200);
    assert.ok(m3u8.headers.get('content-type').includes('application/vnd.apple.mpegurl'));

    const ts = await fetch(`${base}/media/hls/${jobId}/1080p/seg_0000.ts`);
    assert.equal(ts.status, 200);
    assert.equal(ts.headers.get('content-type'), 'video/mp2t');
    assert.ok(ts.headers.get('cache-control').includes('immutable'));

    const traversal = await fetch(`${base}/media/hls/${jobId}/..%2F..%2Fpackage.json`);
    assert.equal(traversal.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(jobDir, { recursive: true, force: true });
  }
});

test('Team and episode cast write endpoints enforce authentication', async () => {
  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const patchRes = await fetch(`${base}/api/team/theabduazimm`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ display_name: 'Hacker' }),
    });
    assert.equal(patchRes.status, 401);

    const avRes = await fetch(`${base}/api/team/theabduazimm/avatar`, { method: 'POST' });
    assert.equal(avRes.status, 401);

    const createRes = await fetch(`${base}/api/team`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'actor1', display_name: 'Actor 1' }),
    });
    assert.equal(createRes.status, 401);

    const castRes = await fetch(`${base}/api/v1/admin/episodes/00000000-0000-0000-0000-000000000001/cast`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cast: [] }),
    });
    assert.equal(castRes.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

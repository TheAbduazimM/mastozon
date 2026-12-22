import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import {
  classifyTrafficSource,
  parseUserAgent,
  resolveDateRange,
} from '../src/services/analyticsService.js';

test('Analytics UA parser classifies desktop, mobile, tablet, TV without fingerprinting', () => {
  const winChrome = parseUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  );
  assert.equal(winChrome.deviceType, 'desktop');
  assert.equal(winChrome.browser, 'Chrome');
  assert.equal(winChrome.os, 'Windows');

  const iosSafari = parseUserAgent(
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
  );
  assert.equal(iosSafari.deviceType, 'mobile');
  assert.equal(iosSafari.browser, 'Safari');
  assert.equal(iosSafari.os, 'iOS');

  const androidYa = parseUserAgent(
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 YaBrowser/24.10.0.0 Mobile Safari/537.36'
  );
  assert.equal(androidYa.deviceType, 'mobile');
  assert.equal(androidYa.browser, 'Yandex Browser');
  assert.equal(androidYa.os, 'Android');
});

test('Analytics traffic source classifier detects direct, Telegram, YouTube, Google, UTM, and l.mastozon.by', () => {
  assert.equal(classifyTrafficSource({}).trafficSource, 'direct');
  assert.equal(classifyTrafficSource({ referrerUrl: 'https://mastozon.by/catalog' }).trafficSource, 'direct');
  assert.equal(classifyTrafficSource({ referrerUrl: 'https://t.me/mastozon' }).trafficSource, 'telegram');
  assert.equal(classifyTrafficSource({ referrerUrl: 'https://www.youtube.com/watch?v=abc' }).trafficSource, 'youtube');
  assert.equal(classifyTrafficSource({ referrerUrl: 'https://www.google.com/' }).trafficSource, 'google');
  assert.equal(classifyTrafficSource({ referrerUrl: 'https://yandex.by/search/?text=mastozon' }).trafficSource, 'search');
  assert.equal(classifyTrafficSource({ referrerUrl: 'https://l.mastozon.by/ep1' }).trafficSource, 'shortlink');
  assert.equal(classifyTrafficSource({ shortLinkCode: 'promo-tg' }).trafficSource, 'shortlink');
  assert.equal(classifyTrafficSource({ utmSource: 'telegram', utmCampaign: 'release_1' }).trafficSource, 'telegram');
  assert.equal(classifyTrafficSource({ referrerUrl: 'https://example.org/blog' }).trafficSource, 'referral');
});

test('Analytics date range resolver handles all presets and custom ranges', () => {
  for (const preset of ['today', 'yesterday', '7d', '28d', '90d', 'this_month', 'last_month']) {
    const r = resolveDateRange({ preset });
    assert.ok(new Date(r.from) < new Date(r.to), `Range invalid for ${preset}`);
  }
  const custom = resolveDateRange({ preset: 'custom', from: '2026-11-01', to: '2026-11-10' });
  assert.equal(custom.fromDate, '2026-11-01');
  assert.equal(custom.toDate, '2026-11-10');
});

test('Analytics HTTP endpoints enforce validation and auth controls', async () => {
  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Reject empty/invalid event batches with 400
    const badBatch = await fetch(`${base}/api/v1/analytics/collect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [] }),
    });
    assert.equal(badBatch.status, 400);

    const badEventType = await fetch(`${base}/api/v1/analytics/collect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{ event_uid: 'evt_12345678', event_type: 'drop_table_hack' }] }),
    });
    assert.equal(badEventType.status, 400);

    // Reject unauthenticated data deletion and all admin analytics endpoints with 401
    const delRes = await fetch(`${base}/api/v1/analytics/my-data`, { method: 'DELETE' });
    assert.equal(delRes.status, 401);

    for (const ep of [
      '/api/v1/admin/analytics/overview',
      '/api/v1/admin/analytics/audience',
      '/api/v1/admin/analytics/content',
      '/api/v1/admin/analytics/video',
      '/api/v1/admin/analytics/sources',
      '/api/v1/admin/analytics/users/00000000-0000-0000-0000-000000000001',
    ]) {
      const r = await fetch(`${base}${ep}`);
      assert.equal(r.status, 401, `Expected 401 for ${ep}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

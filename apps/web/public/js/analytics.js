import { API_BASE, getAccessToken } from './api.js';

// =============================================================================
// MASTOZON ANALYTICS TRACKING SDK (First-Party, Privacy-First, Non-Blocking)
// =============================================================================
const STORAGE_CONSENT_KEY = 'mz_analytics_consent_v1';
const STORAGE_SESSION_KEY = 'mz_analytics_session_v1';
const STORAGE_ATTR_KEY = 'mz_analytics_attr_v1';
const STORAGE_PLAYED_VIDEOS_KEY = 'mz_analytics_played_v1';
const VISITOR_COOKIE = 'mz_vid';

const SESSION_TIMEOUT_MS = 30 * 60 * 1000; // 30 min inactivity timeout
const FLUSH_INTERVAL_MS = 5000;
const MAX_BATCH_SIZE = 10;
const PROGRESS_INTERVAL_SEC = 15; // Never spam video_progress every second

const queue = [];
let flushTimer = null;
let initialized = false;
let currentPagePath = null;
let currentPageEnteredAt = 0;

function randHex(bytes = 12) {
  try {
    const arr = new Uint8Array(bytes);
    crypto.getRandomValues(arr);
    return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return `${Date.now().toString(16)}_${Math.random().toString(16).slice(2, 14)}`;
  }
}

function makeEventUid() {
  return `evt_${Date.now().toString(36)}_${randHex(8)}`;
}

function readCookie(name) {
  try {
    const m = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
    return m ? decodeURIComponent(m[1]) : null;
  } catch {
    return null;
  }
}

function writeCookie(name, value, days = 365) {
  try {
    const maxAge = days * 24 * 60 * 60;
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; SameSite=Lax${secure}`;
  } catch {
    // ignore
  }
}

function clearCookie(name) {
  try {
    document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax`;
  } catch {
    // ignore
  }
}

function readJson(storage, key) {
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJson(storage, key, val) {
  try {
    storage.setItem(key, JSON.stringify(val));
  } catch {
    // ignore storage quota errors
  }
}

// =============================================================================
// CONSENT STATE
// =============================================================================
export function getLocalConsent() {
  const saved = readJson(localStorage, STORAGE_CONSENT_KEY);
  if (saved && typeof saved.analytics_allowed === 'boolean') return saved;
  return {
    decided: false,
    analytics_allowed: false,
    link_history_allowed: false,
    geo_allowed: false,
    policy_version: '1.0',
  };
}

export function isAnalyticsAllowed() {
  const c = getLocalConsent();
  // Collect only when user explicitly consented (or if decided && analytics_allowed)
  return Boolean(c.decided && c.analytics_allowed);
}

export async function syncConsentFromServer() {
  try {
    const headers = {};
    const tok = getAccessToken();
    if (tok) headers.Authorization = `Bearer ${tok}`;
    const resp = await fetch(`${API_BASE}/api/v1/analytics/consent`, {
      credentials: 'include',
      headers,
    });
    if (!resp.ok) return getLocalConsent();
    const json = await resp.json();
    if (json?.data?.decided) {
      writeJson(localStorage, STORAGE_CONSENT_KEY, json.data);
      return json.data;
    }
  } catch {
    // Analytics API offline — stay silent
  }
  return getLocalConsent();
}

export async function saveAnalyticsConsent({
  analytics_allowed,
  link_history_allowed = false,
  geo_allowed = false,
}) {
  const localObj = {
    decided: true,
    analytics_allowed: Boolean(analytics_allowed),
    link_history_allowed: Boolean(analytics_allowed && link_history_allowed),
    geo_allowed: Boolean(analytics_allowed && geo_allowed),
    policy_version: '1.0',
    updated_at: new Date().toISOString(),
  };
  writeJson(localStorage, STORAGE_CONSENT_KEY, localObj);

  if (!localObj.analytics_allowed) {
    queue.length = 0;
    clearCookie(VISITOR_COOKIE);
    try {
      localStorage.removeItem(STORAGE_SESSION_KEY);
      sessionStorage.removeItem(STORAGE_ATTR_KEY);
    } catch {
      // ignore
    }
  }

  try {
    const headers = { 'Content-Type': 'application/json' };
    const tok = getAccessToken();
    if (tok) headers.Authorization = `Bearer ${tok}`;
    const resp = await fetch(`${API_BASE}/api/v1/analytics/consent`, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify({
        visitor_key: readCookie(VISITOR_COOKIE) || undefined,
        analytics_allowed: localObj.analytics_allowed,
        link_history_allowed: localObj.link_history_allowed,
        geo_allowed: localObj.geo_allowed,
        policy_version: localObj.policy_version,
      }),
    });
    if (resp.ok) {
      const json = await resp.json();
      if (json?.data?.visitor_key && localObj.analytics_allowed) {
        writeCookie(VISITOR_COOKIE, json.data.visitor_key, 365);
      }
    }
  } catch {
    // non-blocking
  }

  if (localObj.analytics_allowed) {
    ensureSession(true);
    trackPageView({
      path: `${window.location.pathname}${window.location.search}`,
      title: document.title,
    });
  }

  return localObj;
}

export async function deleteMyAnalyticsData() {
  const headers = {};
  const tok = getAccessToken();
  if (tok) headers.Authorization = `Bearer ${tok}`;
  const resp = await fetch(`${API_BASE}/api/v1/analytics/my-data`, {
    method: 'DELETE',
    credentials: 'include',
    headers,
  });
  if (!resp.ok) {
    const json = await resp.json().catch(() => ({}));
    throw new Error(json?.error?.message || `HTTP ${resp.status}`);
  }
  await saveAnalyticsConsent({ analytics_allowed: false, link_history_allowed: false, geo_allowed: false });
  return resp.json();
}

// =============================================================================
// TRAFFIC ATTRIBUTION (UTM + REFERRER + l.mastozon.by) — PRESERVED ACROSS SPA
// =============================================================================
function captureAttribution() {
  const existing = readJson(sessionStorage, STORAGE_ATTR_KEY) || {};
  const sp = new URLSearchParams(window.location.search);
  const referrer = document.referrer || existing.referrer || null;

  let shortLinkCode = sp.get('sl') || sp.get('short_link') || existing.short_link_code || null;
  let shortLinkTarget = existing.short_link_target || null;

  if (referrer) {
    try {
      const refUrl = new URL(referrer);
      const refHost = refUrl.hostname.toLowerCase();
      if (refHost === 'l.mastozon.by' || refHost === 'links.mastozon.by') {
        const pathCode = refUrl.pathname.replace(/^\/+|\/+$/g, '') || 'root';
        if (!shortLinkCode) shortLinkCode = pathCode;
        if (!shortLinkTarget) shortLinkTarget = `${window.location.pathname}${window.location.search}`;
      }
    } catch {
      // ignore invalid referrer
    }
  }
  if (shortLinkCode && !shortLinkTarget) {
    shortLinkTarget = window.location.pathname;
  }

  const next = {
    referrer,
    utm_source: sp.get('utm_source') || existing.utm_source || null,
    utm_medium: sp.get('utm_medium') || existing.utm_medium || null,
    utm_campaign: sp.get('utm_campaign') || existing.utm_campaign || null,
    utm_content: sp.get('utm_content') || existing.utm_content || null,
    utm_term: sp.get('utm_term') || existing.utm_term || null,
    short_link_code: shortLinkCode,
    short_link_target: shortLinkTarget,
  };

  writeJson(sessionStorage, STORAGE_ATTR_KEY, next);
  return next;
}

// =============================================================================
// VISITOR & SESSION CONTINUITY (CROSS-TAB & RELOAD SAFE)
// =============================================================================
function ensureVisitorKey() {
  let vid = readCookie(VISITOR_COOKIE);
  if (!vid || vid.length < 16) {
    vid = `mzv_${randHex(16)}`;
    writeCookie(VISITOR_COOKIE, vid, 365);
  }
  return vid;
}

function ensureSession(emitStartEvents = false) {
  const now = Date.now();
  const vid = ensureVisitorKey();
  const stored = readJson(localStorage, STORAGE_SESSION_KEY);

  if (
    stored &&
    stored.sessionKey &&
    stored.visitorKey === vid &&
    now - (stored.lastActivityAt || 0) < SESSION_TIMEOUT_MS
  ) {
    stored.lastActivityAt = now;
    writeJson(localStorage, STORAGE_SESSION_KEY, stored);
    return { visitorKey: vid, sessionKey: stored.sessionKey, isNewSession: false };
  }

  const isReturning = Boolean(stored && stored.visitorKey === vid && (stored.visitCount || 0) >= 1);
  const nextState = {
    visitorKey: vid,
    sessionKey: `mzs_${randHex(12)}`,
    lastActivityAt: now,
    visitCount: (stored?.visitCount || 0) + 1,
  };
  writeJson(localStorage, STORAGE_SESSION_KEY, nextState);

  if (emitStartEvents && isAnalyticsAllowed()) {
    enqueueEvent({
      event_type: 'session_start',
      path: `${window.location.pathname}${window.location.search}`,
      page_title: document.title,
    });
    if (isReturning) {
      enqueueEvent({
        event_type: 'return_visit',
        path: `${window.location.pathname}${window.location.search}`,
        page_title: document.title,
      });
    }
  }

  return { visitorKey: vid, sessionKey: nextState.sessionKey, isNewSession: true, isReturning };
}

export function resetSessionOnLogout() {
  if (isAnalyticsAllowed()) {
    enqueueEvent({
      event_type: 'logout',
      path: `${window.location.pathname}${window.location.search}`,
    });
    enqueueEvent({
      event_type: 'session_end',
      path: `${window.location.pathname}${window.location.search}`,
    });
    flushEvents(true);
  }
  try {
    const stored = readJson(localStorage, STORAGE_SESSION_KEY);
    if (stored) {
      stored.sessionKey = `mzs_${randHex(12)}`;
      stored.lastActivityAt = Date.now();
      writeJson(localStorage, STORAGE_SESSION_KEY, stored);
    }
  } catch {
    // ignore
  }
}

// =============================================================================
// ASYNC BATCH QUEUE & TRANSPORT (NON-BLOCKING, BEACON ON UNLOAD)
// =============================================================================
export function enqueueEvent(eventData) {
  if (!isAnalyticsAllowed()) return;
  try {
    ensureSession(true);
    queue.push({
      event_uid: eventData.event_uid || makeEventUid(),
      occurred_at: eventData.occurred_at || new Date().toISOString(),
      ...eventData,
    });
    if (queue.length >= MAX_BATCH_SIZE) {
      flushEvents(false);
    }
  } catch {
    // Never break UI
  }
}

export async function flushEvents(useBeacon = false) {
  if (queue.length === 0) return;
  if (!isAnalyticsAllowed()) {
    queue.length = 0;
    return;
  }

  const { visitorKey, sessionKey } = ensureSession(false);
  const attribution = captureAttribution();
  const batch = queue.splice(0, 50);
  const payload = JSON.stringify({
    visitor_key: visitorKey,
    session_key: sessionKey,
    attribution,
    events: batch,
  });
  const url = `${API_BASE}/api/v1/analytics/collect`;

  try {
    if (useBeacon && typeof navigator.sendBeacon === 'function' && !getAccessToken()) {
      const blob = new Blob([payload], { type: 'text/plain;charset=UTF-8' });
      navigator.sendBeacon(url, blob);
      return;
    }

    const headers = { 'Content-Type': 'application/json' };
    const tok = getAccessToken();
    if (tok) headers.Authorization = `Bearer ${tok}`;

    const resp = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      keepalive: useBeacon,
      headers,
      body: payload,
    });

    if (resp.ok) {
      const json = await resp.json().catch(() => null);
      if (json?.data?.session_key) {
        const stored = readJson(localStorage, STORAGE_SESSION_KEY) || {};
        stored.sessionKey = json.data.session_key;
        stored.lastActivityAt = Date.now();
        writeJson(localStorage, STORAGE_SESSION_KEY, stored);
      }
      if (json?.data?.visitor_key) {
        writeCookie(VISITOR_COOKIE, json.data.visitor_key, 365);
      }
    }
  } catch {
    // Analytics API unavailable — silently ignore so site never degrades
  }
}

// =============================================================================
// HIGH-LEVEL TRACKING HELPERS
// =============================================================================
function emitPageLeaveIfNeeded() {
  if (!currentPagePath || !currentPageEnteredAt || !isAnalyticsAllowed()) return;
  const elapsedSec = Math.min(14400, Math.max(0, Math.round((Date.now() - currentPageEnteredAt) / 1000)));
  enqueueEvent({
    event_type: 'page_leave',
    path: currentPagePath,
    duration_seconds: elapsedSec,
  });
}

export function trackPageView({ path, title } = {}) {
  const nextPath = path || `${window.location.pathname}${window.location.search}`;
  captureAttribution();

  if (currentPagePath && currentPagePath !== nextPath) {
    emitPageLeaveIfNeeded();
  }
  currentPagePath = nextPath;
  currentPageEnteredAt = Date.now();

  if (!isAnalyticsAllowed()) return;
  enqueueEvent({
    event_type: 'page_view',
    path: nextPath,
    page_title: title || document.title,
  });
}

export function trackContentView(eventType, { entityType, entityId, entityLabel, path } = {}) {
  if (!isAnalyticsAllowed()) return;
  enqueueEvent({
    event_type: eventType,
    path: path || `${window.location.pathname}${window.location.search}`,
    page_title: entityLabel || document.title,
    entity_type: entityType,
    entity_id: entityId,
    entity_label: entityLabel,
  });
}

// =============================================================================
// VIDEO PLAYER ANALYTICS TRACKER (DEBOUNCED, THROTTLED, REPLAY-AWARE)
// =============================================================================
export function attachVideoAnalytics(videoEl, { videoId, episodeId = null, animeId = null, title = null } = {}) {
  if (!videoEl || !videoId) return () => {};

  const playbackId = `pb_${Date.now().toString(36)}_${randHex(8)}`;
  const path = `${window.location.pathname}${window.location.search}`;
  const reachedMilestones = new Set();
  let hasStarted = false;
  let lastProgressWallMs = 0;
  let lastTrackedPos = 0;
  let seekTimer = null;

  function hasPlayedBefore(vid) {
    const map = readJson(localStorage, STORAGE_PLAYED_VIDEOS_KEY) || {};
    return Boolean(map[vid]);
  }
  function markPlayed(vid) {
    const map = readJson(localStorage, STORAGE_PLAYED_VIDEOS_KEY) || {};
    map[vid] = Date.now();
    writeJson(localStorage, STORAGE_PLAYED_VIDEOS_KEY, map);
  }

  function emitVideo(eventType, extra = {}) {
    if (!isAnalyticsAllowed()) return;
    const pos = Math.max(0, Math.round(videoEl.currentTime || 0));
    const dur = Math.max(0, Math.round(Number.isFinite(videoEl.duration) ? videoEl.duration : 0));
    enqueueEvent({
      event_type: eventType,
      path,
      entity_type: 'episode',
      entity_id: episodeId || videoId,
      entity_label: title,
      playback_id: playbackId,
      video_id: String(videoId),
      episode_id: episodeId,
      anime_id: animeId,
      position_seconds: pos,
      duration_seconds: dur,
      ...extra,
    });
  }

  const onPlay = () => {
    if (!hasStarted) {
      hasStarted = true;
      const isReplay = hasPlayedBefore(videoId);
      markPlayed(videoId);
      lastProgressWallMs = Date.now();
      lastTrackedPos = videoEl.currentTime || 0;
      emitVideo('video_start', { is_replay: isReplay, watched_delta_seconds: 0 });
    } else {
      lastProgressWallMs = Date.now();
      lastTrackedPos = videoEl.currentTime || 0;
      emitVideo('video_resume', { watched_delta_seconds: 0 });
    }
  };

  const onPause = () => {
    if (!hasStarted || videoEl.ended) return;
    const delta = Math.min(60, Math.max(0, Math.round((Date.now() - lastProgressWallMs) / 1000)));
    lastProgressWallMs = Date.now();
    emitVideo('video_pause', { watched_delta_seconds: delta });
    flushEvents(false);
  };

  const onSeeked = () => {
    if (!hasStarted) return;
    clearTimeout(seekTimer);
    seekTimer = setTimeout(() => {
      lastTrackedPos = videoEl.currentTime || 0;
      lastProgressWallMs = Date.now();
      emitVideo('video_seek', { watched_delta_seconds: 0 });
    }, 800);
  };

  const onTimeUpdate = () => {
    if (!hasStarted || videoEl.paused) return;
    const dur = videoEl.duration;
    const pos = videoEl.currentTime || 0;

    // One-shot percentage milestones
    if (Number.isFinite(dur) && dur > 5) {
      const pct = (pos / dur) * 100;
      const milestones = [
        [25, 'video_25_percent'],
        [50, 'video_50_percent'],
        [75, 'video_75_percent'],
        [90, 'video_90_percent'],
      ];
      for (const [threshold, evtName] of milestones) {
        if (pct >= threshold && !reachedMilestones.has(evtName)) {
          reachedMilestones.add(evtName);
          emitVideo(evtName, { watched_delta_seconds: 0 });
        }
      }
    }

    // Throttled video_progress every 15s of real playback
    const nowMs = Date.now();
    const elapsedSec = (nowMs - lastProgressWallMs) / 1000;
    if (elapsedSec >= PROGRESS_INTERVAL_SEC && Math.abs(pos - lastTrackedPos) >= 3) {
      const delta = Math.min(60, Math.round(elapsedSec));
      lastProgressWallMs = nowMs;
      lastTrackedPos = pos;
      emitVideo('video_progress', { watched_delta_seconds: delta });
    }
  };

  const onEnded = () => {
    if (!hasStarted) return;
    const delta = Math.min(60, Math.max(0, Math.round((Date.now() - lastProgressWallMs) / 1000)));
    if (!reachedMilestones.has('video_complete')) {
      reachedMilestones.add('video_complete');
      emitVideo('video_complete', { watched_delta_seconds: delta });
    }
    flushEvents(false);
  };

  videoEl.addEventListener('play', onPlay);
  videoEl.addEventListener('pause', onPause);
  videoEl.addEventListener('seeked', onSeeked);
  videoEl.addEventListener('timeupdate', onTimeUpdate);
  videoEl.addEventListener('ended', onEnded);

  return () => {
    clearTimeout(seekTimer);
    videoEl.removeEventListener('play', onPlay);
    videoEl.removeEventListener('pause', onPause);
    videoEl.removeEventListener('seeked', onSeeked);
    videoEl.removeEventListener('timeupdate', onTimeUpdate);
    videoEl.removeEventListener('ended', onEnded);
    flushEvents(false);
  };
}

// =============================================================================
// CONSENT BANNER & SDK LIFECYCLE INITIALIZATION
// =============================================================================
export function mountConsentBanner() {
  const consent = getLocalConsent();
  if (consent.decided) return;
  if (document.getElementById('mz-consent-banner')) return;

  const el = document.createElement('div');
  el.id = 'mz-consent-banner';
  el.className = 'consent-banner';
  el.innerHTML = `
    <div class="consent-text">
      <strong>🍪 Приватность и аналитика Mastozon</strong>
      <p>Мы используем собственную first-party аналитику без сторонних трекеров, чтобы улучшать плеер и каталог. Вы можете выбрать уровень согласия или отказаться в любой момент в настройках.</p>
    </div>
    <div class="consent-actions">
      <button type="button" class="btn btn-primary btn-sm" id="mz-consent-accept">Принять</button>
      <button type="button" class="btn btn-sm" id="mz-consent-basic">Без привязки профиля</button>
      <button type="button" class="btn btn-sm" id="mz-consent-decline">Отказаться</button>
    </div>
  `;
  document.body.appendChild(el);

  const close = () => el.remove();
  el.querySelector('#mz-consent-accept')?.addEventListener('click', async () => {
    close();
    await saveAnalyticsConsent({ analytics_allowed: true, link_history_allowed: true, geo_allowed: true });
  });
  el.querySelector('#mz-consent-basic')?.addEventListener('click', async () => {
    close();
    await saveAnalyticsConsent({ analytics_allowed: true, link_history_allowed: false, geo_allowed: false });
  });
  el.querySelector('#mz-consent-decline')?.addEventListener('click', async () => {
    close();
    await saveAnalyticsConsent({ analytics_allowed: false, link_history_allowed: false, geo_allowed: false });
  });
}

export async function initAnalyticsSdk() {
  if (initialized) return;
  initialized = true;

  captureAttribution();
  await syncConsentFromServer();

  if (isAnalyticsAllowed()) {
    ensureSession(true);
  } else {
    mountConsentBanner();
  }

  flushTimer = setInterval(() => {
    flushEvents(false);
  }, FLUSH_INTERVAL_MS);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      emitPageLeaveIfNeeded();
      flushEvents(true);
    }
  });

  window.addEventListener('pagehide', () => {
    emitPageLeaveIfNeeded();
    enqueueEvent({
      event_type: 'session_end',
      path: `${window.location.pathname}${window.location.search}`,
    });
    flushEvents(true);
  });
}

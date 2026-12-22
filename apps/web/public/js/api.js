const runtime = window.__MASTOZON_CONFIG__ || {};
export const API_BASE = (runtime.apiBaseUrl || 'http://localhost:4000').replace(/\/+$/, '');
export const BRAND_NAME = runtime.brandName || 'MASTOZON';

let accessToken = null;
let refreshPromise = null;

export function getAccessToken() {
  return accessToken;
}

export function setAccessToken(token) {
  accessToken = token || null;
}

export async function refreshSession() {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    try {
      const resp = await fetch(`${API_BASE}/api/v1/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!resp.ok) {
        accessToken = null;
        return null;
      }
      const json = await resp.json();
      accessToken = json.data?.access_token || null;
      return json.data || null;
    } catch {
      accessToken = null;
      return null;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

export async function apiFetch(path, { method = 'GET', body = null, formData = null, retryAuth = true } = {}) {
  const headers = {};
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  let payload = undefined;
  if (formData) {
    payload = formData;
  } else if (body instanceof FormData) {
    payload = body;
  } else if (body !== null) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  let resp = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: payload,
    credentials: 'include',
  });

  if (resp.status === 401 && retryAuth && path !== '/api/v1/auth/refresh') {
    const refreshed = await refreshSession();
    if (refreshed?.access_token) {
      headers.Authorization = `Bearer ${refreshed.access_token}`;
      resp = await fetch(`${API_BASE}${path}`, {
        method,
        headers,
        body: payload,
        credentials: 'include',
      });
    }
  }

  const text = await resp.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!resp.ok) {
    const err = new Error(json?.error?.message || `HTTP ${resp.status}`);
    err.status = resp.status;
    err.code = json?.error?.code || 'HTTP_ERROR';
    err.details = json?.error?.details;
    throw err;
  }

  return json?.data;
}

export function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

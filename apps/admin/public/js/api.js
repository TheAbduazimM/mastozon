const runtime = window.__MASTOZON_ADMIN_CONFIG__ || {};
export const API_BASE = (runtime.apiBaseUrl || 'http://localhost:4000').replace(/\/+$/, '');
export const BRAND_NAME = runtime.brandName || 'MASTOZON';

let token = null;

export function setToken(t) {
  token = t || null;
}
export function getToken() {
  return token;
}

export async function refreshAuth() {
  try {
    const resp = await fetch(`${API_BASE}/api/v1/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
    });
    if (!resp.ok) return null;
    const json = await resp.json();
    token = json.data?.access_token || null;
    return json.data || null;
  } catch {
    return null;
  }
}

export async function api(path, { method = 'GET', body = null, formData = null } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (formData) payload = formData;
  else if (body instanceof FormData) payload = body;
  else if (body !== null) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  let resp = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: payload,
    credentials: 'include',
  });

  if (resp.status === 401 && path !== '/api/v1/auth/refresh') {
    const refreshed = await refreshAuth();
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
    err.code = json?.error?.code;
    throw err;
  }
  return json?.data;
}

export function uploadWithProgress(path, formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_BASE}${path}`, true);
    xhr.withCredentials = true;
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      try {
        const json = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300) resolve(json.data);
        else reject(new Error(json.error?.message || `HTTP ${xhr.status}`));
      } catch {
        reject(new Error(`Upload failed (${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error('Network upload error'));
    xhr.send(formData);
  });
}

export function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

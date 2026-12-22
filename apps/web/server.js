import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, 'public');
const sharedDir = path.resolve(__dirname, '../../shared');

// Minimal .env loader (zero dependencies for web static server)
function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv(path.resolve(__dirname, '../../.env'));

const PORT = Number.parseInt(process.env.WEB_PORT || process.env.PORT || '3000', 10);
const HOST = (process.env.BIND_HOST || '0.0.0.0').trim();
const API_BASE_URL = (process.env.API_PUBLIC_URL || 'http://localhost:4000').replace(/\/+$/, '');
const BRAND_NAME = process.env.BRAND_NAME || 'MASTOZON';
const LINKS_CONFIG = {
  site: (process.env.LINKS_SITE_URL || process.env.WEB_PUBLIC_URL || 'https://mastozon.by').trim(),
  telegram: (process.env.LINKS_TELEGRAM_URL || 'https://t.me/mastozonbot').trim(),
  youtube: (process.env.LINKS_YOUTUBE_URL || 'https://youtube.com/@mastozon').trim(),
  instagram: (process.env.LINKS_INSTAGRAM_URL || 'https://instagram.com/mastozon').trim(),
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

const IS_PROD = process.env.NODE_ENV === 'production';

function sendFile(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const isAssetCode = ext === '.html' || ext === '.css' || ext === '.js';
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': !IS_PROD || isAssetCode ? 'no-cache' : 'public, max-age=86400',
  });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(reqUrl.pathname);
  const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase();
  const hostname = hostHeader.split(':')[0];

  if (pathname === '/runtime-config.js') {
    const inferredApi =
      hostname.endsWith('mastozon.by') && !process.env.API_PUBLIC_URL
        ? 'https://api.mastozon.by'
        : hostname.endsWith('mastazon.ru') && !process.env.API_PUBLIC_URL
          ? 'https://api.mastazon.ru'
          : API_BASE_URL;
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(
      `window.__MASTOZON_CONFIG__ = ${JSON.stringify({
        apiBaseUrl: inferredApi,
        brandName: BRAND_NAME,
        links: LINKS_CONFIG,
      })};\n`
    );
    return;
  }

  if (pathname.startsWith('/shared/')) {
    const relShared = pathname.slice('/shared/'.length);
    const sharedFile = path.resolve(sharedDir, relShared);
    if (sharedFile.startsWith(sharedDir + path.sep) && fs.existsSync(sharedFile) && fs.statSync(sharedFile).isFile()) {
      return sendFile(res, sharedFile);
    }
  }

  if (pathname === '/links' || pathname === '/links/') {
    const linksFile = path.join(publicDir, 'links.html');
    if (fs.existsSync(linksFile)) return sendFile(res, linksFile);
  }

  // Short-link attribution helper for l.mastozon.by or /l/:code -> redirects with preserved UTM & sl=<code>
  if (hostname.startsWith('l.') || pathname.startsWith('/l/')) {
    const code = pathname.startsWith('/l/')
      ? pathname.slice('/l/'.length).replace(/^\/+|\/+$/g, '')
      : pathname.replace(/^\/+|\/+$/g, '');
    const targetParam = reqUrl.searchParams.get('to') || reqUrl.searchParams.get('url');
    const siteBase = (LINKS_CONFIG.site || 'https://mastozon.by').replace(/\/+$/, '');
    const dest = new URL(
      targetParam && targetParam.startsWith('/') ? targetParam : '/',
      siteBase
    );
    for (const [k, v] of reqUrl.searchParams.entries()) {
      if (k !== 'to' && k !== 'url') dest.searchParams.set(k, v);
    }
    if (code) dest.searchParams.set('sl', code);
    if (!dest.searchParams.has('utm_source')) dest.searchParams.set('utm_source', 'l.mastozon.by');
    res.writeHead(302, { Location: dest.toString(), 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  const candidate = path.resolve(publicDir, `.${pathname}`);
  if (candidate.startsWith(publicDir) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return sendFile(res, candidate);
  }

  // Subdomain links.mastozon.by -> bio-links hub page
  if (hostname.startsWith('links.')) {
    const linksFile = path.join(publicDir, 'links.html');
    if (fs.existsSync(linksFile)) return sendFile(res, linksFile);
  }

  // SPA fallback to index.html for client-side routes (/catalog, /anime/:slug, /watch/:id, etc.)
  return sendFile(res, path.join(publicDir, 'index.html'));
});

server.listen(PORT, HOST, () => {
  console.log(`[${BRAND_NAME} WEB] listening on http://${HOST}:${PORT} (API: ${API_BASE_URL})`);
});

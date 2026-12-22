import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, 'public');
const sharedDir = path.resolve(__dirname, '../../shared');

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

const PORT = Number.parseInt(process.env.ADMIN_PORT || process.env.PORT || '3001', 10);
const HOST = (process.env.BIND_HOST || '0.0.0.0').trim();
const API_BASE_URL = (process.env.API_PUBLIC_URL || 'http://localhost:4000').replace(/\/+$/, '');
const BRAND_NAME = process.env.BRAND_NAME || 'MASTOZON';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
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

  if (pathname === '/runtime-config.js') {
    const host = String(req.headers.host || '').toLowerCase();
    const inferredApi =
      host.endsWith('mastozon.by') && !process.env.API_PUBLIC_URL
        ? 'https://api.mastozon.by'
        : host.endsWith('mastazon.ru') && !process.env.API_PUBLIC_URL
          ? 'https://api.mastazon.ru'
          : API_BASE_URL;
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(
      `window.__MASTOZON_ADMIN_CONFIG__ = ${JSON.stringify({
        apiBaseUrl: inferredApi,
        brandName: BRAND_NAME,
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

  const candidate = path.resolve(publicDir, `.${pathname}`);
  if (candidate.startsWith(publicDir) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return sendFile(res, candidate);
  }

  return sendFile(res, path.join(publicDir, 'index.html'));
});

server.listen(PORT, HOST, () => {
  console.log(`[${BRAND_NAME} ADMIN] listening on http://${HOST}:${PORT} (API: ${API_BASE_URL})`);
});

import { execFileSync, spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureLocalPostgres, stopLocalPostgresGracefully } from './ensure-local-pg.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function isPortOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    socket.setTimeout(500);
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('error', () => resolve(false));
  });
}

async function waitForPort(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isPortOpen(port)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

const children = [];

function spawnTagged(name, color, cmd, args, cwd) {
  const child = spawn(cmd, args, {
    cwd,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  const reset = '\x1b[0m';
  const pipeStream = (stream, isErr) => {
    stream.setEncoding('utf8');
    let buf = '';
    stream.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        (isErr ? process.stderr : process.stdout).write(`${color}[${name}]${reset} ${line}\n`);
      }
    });
  };
  pipeStream(child.stdout, false);
  pipeStream(child.stderr, true);
  return child;
}

async function main() {
  console.log('[BOOT ] Checking local PostgreSQL 19...');
  await ensureLocalPostgres();

  console.log('[DB   ] Running migrations & seed...');
  execFileSync(process.execPath, ['src/db/migrate.js'], {
    cwd: path.join(rootDir, 'apps/api'),
    stdio: 'inherit',
  });
  execFileSync(process.execPath, ['src/db/seed.js'], {
    cwd: path.join(rootDir, 'apps/api'),
    stdio: 'inherit',
  });

  console.log('[BOOT ] Starting API (:4000), Watching Site (:3000), and Admin Panel (:3001)...');
  spawnTagged('API  ', '\x1b[35m', process.execPath, ['src/server.js'], path.join(rootDir, 'apps/api'));
  spawnTagged('WEB  ', '\x1b[36m', process.execPath, ['server.js'], path.join(rootDir, 'apps/web'));
  spawnTagged('ADMIN', '\x1b[33m', process.execPath, ['server.js'], path.join(rootDir, 'apps/admin'));

  await Promise.all([waitForPort(4000, 15000), waitForPort(3000, 15000), waitForPort(3001, 15000)]);

  const health = await fetch('http://127.0.0.1:4000/health').then((r) => r.json());
  console.log('');
  console.log('============================================================');
  console.log(' MASTOZON LOCALHOST STACK IS RUNNING');
  console.log('------------------------------------------------------------');
  console.log(' Watching Site (mastazon.ru):       http://localhost:3000');
  console.log(' Admin Control Room (admin.*):      http://localhost:3001');
  console.log(' REST API & Swagger UI (api.*):     http://localhost:4000/docs');
  console.log(' API Health:                        ' + JSON.stringify(health));
  console.log('============================================================');
  console.log('');
}

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n[STOP ] Shutting down Mastozon services...');
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
  stopLocalPostgresGracefully();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((err) => {
  console.error('[local-stack fatal]', err);
  shutdown();
});

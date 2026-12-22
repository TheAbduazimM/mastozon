import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pgBin = 'C:\\Program Files\\PostgreSQL\\19\\bin';
const pgDataDir = path.join(rootDir, '.pgdata');
const pgLogFile = path.join(rootDir, 'postgres-local.log');
const PG_PORT = 5433;

function isPgReady() {
  const pgIsReady = path.join(pgBin, 'pg_isready.exe');
  try {
    execFileSync(
      pgIsReady,
      ['-h', '127.0.0.1', '-p', String(PG_PORT), '-U', 'mastazon', '-d', 'postgres', '-t', '2'],
      { stdio: 'ignore' }
    );
    return true;
  } catch {
    return false;
  }
}

function getCurrentWindowsUser() {
  try {
    return execFileSync('whoami.exe', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return os.userInfo().username;
  }
}

function ensurePostgresConfSettings() {
  const confPath = path.join(pgDataDir, 'postgresql.conf');
  if (!fs.existsSync(confPath)) return;
  let content = fs.readFileSync(confPath, 'utf8');
  if (!/^port\s*=\s*5433/m.test(content)) {
    content += `\nlisten_addresses = '127.0.0.1'\nport = ${PG_PORT}\n`;
    fs.writeFileSync(confPath, content, 'utf8');
  }
}

async function cleanupOrphanedPostgres() {
  const pidFile = path.join(pgDataDir, 'postmaster.pid');
  const pgCtl = path.join(pgBin, 'pg_ctl.exe');

  if (fs.existsSync(pidFile)) {
    try {
      execFileSync(pgCtl, ['stop', '-D', pgDataDir, '-m', 'immediate', '-t', '3'], { stdio: 'ignore' });
    } catch {
      // ignore if postmaster already exited
    }
  }

  // Kill any orphaned child postgres.exe workers (walwriter/checkpointer) owned by current user
  // that are still holding the Windows shared memory block ("pre-existing shared memory block is still in use").
  const currentUser = getCurrentWindowsUser();
  try {
    execFileSync(
      'taskkill.exe',
      ['/F', '/FI', `USERNAME eq ${currentUser}`, '/IM', 'postgres.exe'],
      { stdio: 'ignore' }
    );
  } catch {
    // ignore if none running
  }
  try {
    // Fallback for localized Windows where /FI USERNAME filter may not match;
    // in a non-elevated shell this only terminates current-user postgres.exe processes.
    execFileSync('taskkill.exe', ['/F', '/IM', 'postgres.exe'], { stdio: 'ignore' });
  } catch {
    // ignore
  }

  await new Promise((r) => setTimeout(r, 600));

  if (fs.existsSync(pidFile)) {
    try {
      fs.unlinkSync(pidFile);
    } catch {
      // ignore
    }
  }
}

function printLogTail() {
  if (!fs.existsSync(pgLogFile)) return;
  const lines = fs.readFileSync(pgLogFile, 'utf8').trim().split(/\r?\n/).slice(-10);
  if (lines.length) {
    console.error('[PG LOG]\n  ' + lines.join('\n  '));
  }
}

export async function ensureLocalPostgres() {
  const envFile = path.join(rootDir, '.env');
  const envText = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  const usesLocal5433 = !envText || envText.includes(':5433/');

  if (!usesLocal5433 || !fs.existsSync(path.join(pgBin, 'pg_ctl.exe'))) {
    return;
  }

  if (!fs.existsSync(path.join(pgDataDir, 'PG_VERSION'))) {
    console.log('[PG   ] Initializing local PostgreSQL 19 cluster in .pgdata...');
    execFileSync(
      path.join(pgBin, 'initdb.exe'),
      ['-D', pgDataDir, '-U', 'mastazon', '-E', 'UTF8', '--locale=C', '--auth=trust'],
      { stdio: 'inherit' }
    );
  }

  ensurePostgresConfSettings();

  if (!isPgReady()) {
    await cleanupOrphanedPostgres();
    console.log(`[PG   ] Starting PostgreSQL 19 on 127.0.0.1:${PG_PORT}...`);
    try {
      execFileSync(
        path.join(pgBin, 'pg_ctl.exe'),
        ['start', '-w', '-t', '25', '-D', pgDataDir, '-l', pgLogFile],
        { stdio: 'inherit' }
      );
    } catch (err) {
      printLogTail();
      throw err;
    }
  }

  const psqlExe = path.join(pgBin, 'psql.exe');
  const checkDb = execFileSync(
    psqlExe,
    ['-h', '127.0.0.1', '-p', String(PG_PORT), '-U', 'mastazon', '-d', 'postgres', '-tAc', "SELECT 1 FROM pg_database WHERE datname='mastazon'"],
    { encoding: 'utf8' }
  ).trim();

  if (checkDb !== '1') {
    execFileSync(
      psqlExe,
      ['-h', '127.0.0.1', '-p', String(PG_PORT), '-U', 'mastazon', '-d', 'postgres', '-c', 'CREATE DATABASE mastazon'],
      { stdio: 'inherit' }
    );
    console.log('[PG   ] Created database "mastazon".');
  }
}

export function stopLocalPostgresGracefully() {
  const pgCtl = path.join(pgBin, 'pg_ctl.exe');
  if (fs.existsSync(pgDataDir) && fs.existsSync(pgCtl) && fs.existsSync(path.join(pgDataDir, 'postmaster.pid'))) {
    try {
      execFileSync(pgCtl, ['stop', '-D', pgDataDir, '-m', 'fast', '-t', '10'], { stdio: 'inherit' });
    } catch {
      // ignore on exit
    }
  }
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  ensureLocalPostgres().catch((err) => {
    console.error('[PG   ] Failed to ensure local PostgreSQL:', err.message);
    process.exit(1);
  });
}

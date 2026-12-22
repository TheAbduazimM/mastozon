import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const services = [
  { name: 'API  ', color: '\x1b[35m', cwd: path.join(rootDir, 'apps/api'), args: ['--watch', 'src/server.js'] },
  { name: 'WEB  ', color: '\x1b[36m', cwd: path.join(rootDir, 'apps/web'), args: ['--watch', 'server.js'] },
  { name: 'ADMIN', color: '\x1b[33m', cwd: path.join(rootDir, 'apps/admin'), args: ['--watch', 'server.js'] },
];

const reset = '\x1b[0m';
const children = [];

for (const svc of services) {
  const child = spawn(process.execPath, svc.args, {
    cwd: svc.cwd,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);

  const prefix = (stream, isErr) => {
    stream.setEncoding('utf8');
    let buf = '';
    stream.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const out = isErr ? process.stderr : process.stdout;
        out.write(`${svc.color}[${svc.name}]${reset} ${line}\n`);
      }
    });
  };
  prefix(child.stdout, false);
  prefix(child.stderr, true);

  child.on('exit', (code) => {
    process.stdout.write(`${svc.color}[${svc.name}]${reset} exited with code ${code}\n`);
  });
}

const shutdown = () => {
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// `npm start` in Application/: runs the whole Photo Sorter on this PC.
//  1. starts the database container (photo-sorter-db, Docker Desktop must be open)
//  2. builds the web page (frontend/) and the Go server (backend/)
//  3. runs the server (http://127.0.0.1:3000) and the guest app (port 8000) until Ctrl+C
// `npm start -- --no-guest` leaves the guest app out.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const win = process.platform === 'win32';
const noGuest = process.argv.includes('--no-guest');

function fail(message) {
  console.error(`\n[start] ${message}`);
  process.exit(1);
}

function run(title, cmd, args, cwd) {
  console.log(`[start] ${title}`);
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (r.error) fail(`${title} failed: ${r.error.message}`);
  if (r.status !== 0) fail(`${title} failed (exit code ${r.status})`);
}

function portBusy(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

// Go may be installed after this terminal was opened, so look in its usual folder too
function findGo() {
  const r = spawnSync('go', ['version']);
  if (r.status === 0) return 'go';
  const known = win ? 'C:\\Program Files\\Go\\bin\\go.exe' : '/usr/local/go/bin/go';
  if (existsSync(known)) return known;
  fail('Go is not installed. Install it (winget install GoLang.Go) and open a new terminal.');
}

// 1. database
const docker = spawnSync('docker', ['start', 'photo-sorter-db'], { encoding: 'utf8' });
if (docker.error || docker.status !== 0) {
  const why = (docker.stderr || docker.error?.message || '').trim();
  if (/no such container/i.test(why)) {
    fail('The database container does not exist yet. Create it once with: docker compose up -d');
  }
  fail(`The database could not start. Is Docker Desktop open?\n        ${why}`);
}
console.log('[start] Database is running (photo-sorter-db)');

// 2. builds. npm runs through node itself (npm on Windows is a .cmd file, which needs a shell)
const besideNode = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const npmCli = process.env.npm_execpath?.endsWith('.js') ? process.env.npm_execpath : existsSync(besideNode) ? besideNode : null;
const npm = (args) => (npmCli ? [process.execPath, [npmCli, ...args]] : ['npm', args]);
if (!existsSync(path.join(here, 'frontend', 'node_modules'))) {
  run('Installing the web page packages', ...npm(['ci']), path.join(here, 'frontend'));
}
run('Building the web page', ...npm(['run', 'build']), path.join(here, 'frontend'));
const exe = win ? 'photo-sorter.exe' : 'photo-sorter';
run('Building the server', findGo(), ['build', '-o', exe, '.'], path.join(here, 'backend'));

// 3. servers
const children = [];
function start(name, cmd, args, cwd) {
  const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const prefix = (chunk) => chunk.toString().split(/\r?\n/).filter(Boolean).forEach((l) => console.log(`[${name}] ${l}`));
  child.stdout.on('data', prefix);
  child.stderr.on('data', prefix);
  child.on('error', (e) => console.error(`[${name}] could not start: ${e.message}`));
  child.on('exit', (code) => {
    console.log(`[${name}] stopped${code ? ` (exit code ${code})` : ''}`);
    if (!stopping) stopAll(code || 1);
  });
  children.push(child);
}

let stopping = false;
function stopAll(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill();
  setTimeout(() => process.exit(code), 500);
}
process.on('SIGINT', () => stopAll(0));
process.on('SIGTERM', () => stopAll(0));

if (await portBusy(3000)) fail('Port 3000 is already in use: Photo Sorter is probably running already (http://127.0.0.1:3000).');
start('server', path.join(here, 'backend', exe), [], path.join(here, 'backend'));

if (!noGuest) {
  const python = path.join(here, 'ai', 'venv', win ? 'Scripts/python.exe' : 'bin/python');
  if (!existsSync(python)) {
    console.log('[start] No Python venv in ai/venv, so the guest app is left out.');
  } else if (await portBusy(8000)) {
    console.log('[start] Port 8000 is already in use, so the guest app is not started again.');
  } else {
    start('guest', python, ['main.py'], path.join(here, 'guest_app'));
  }
}
console.log('[start] Open http://127.0.0.1:3000 · press Ctrl+C to stop');

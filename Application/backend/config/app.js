// Settings of the web server itself: the Python used for pipeline steps, port and host.
import fs from 'node:fs';
import path from 'node:path';
import { AI_DIR } from './paths.js';

export const VENV_PY = process.platform === 'win32'
  ? path.join(AI_DIR, 'venv', 'Scripts', 'python.exe')
  : path.join(AI_DIR, 'venv', 'bin', 'python');

export const PYTHON = process.env.PYTHON || (fs.existsSync(VENV_PY) ? VENV_PY : 'python');

export const PORT = Number(process.env.WEB_PORT || 3000);

export const HOST = process.env.WEB_HOST || '127.0.0.1'; // local only: this app can run scripts and open files

// Demo reels (templates): request handlers (the routes are in routes/templates.js).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PYTHON } from '../config/app.js';
import { AI_DIR, TEMPLATES_DIR } from '../config/paths.js';
import { HttpError, wrap } from '../services/http.js';
import { VIDEO_EXT, readTemplate, templateFrames } from '../services/reels.js';

export const getTemplates = (_req, res) => {
  const list = fs.existsSync(TEMPLATES_DIR)
    ? fs.readdirSync(TEMPLATES_DIR).map(readTemplate).filter(Boolean).sort((a, b) => String(b.created).localeCompare(String(a.created)))
    : [];
  res.json({ templates: list });
};

export const postTemplatesUpload = wrap(async (req, res) => {
  const original = path.basename(String(req.query.name || 'demo.mp4'));
  const ext = path.extname(original).toLowerCase();
  if (!VIDEO_EXT.has(ext)) throw new HttpError(400, `Use a video file: ${[...VIDEO_EXT].join(', ')}`);
  if (!req.body?.length) throw new HttpError(400, 'The file is empty');
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const dir = path.join(TEMPLATES_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const demo = path.join(dir, `demo${ext}`);
  fs.writeFileSync(demo, req.body);
  const name = String(req.query.title || '').trim().slice(0, 60) || path.parse(original).name.slice(0, 60);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ name, created: new Date().toISOString(), file: original }, null, 2));
  try {
    await new Promise((resolve, reject) => {
      execFile(PYTHON, ['analyze_template.py', demo, dir], { cwd: AI_DIR, timeout: 5 * 60 * 1000, windowsHide: true },
        (err, stdout, stderr) => (err ? reject(new Error((stderr || stdout || err.message).trim().split('\n').pop())) : resolve()));
    });
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new HttpError(400, `Could not read this video: ${e.message}`);
  }
  res.json({ ok: true, template: readTemplate(id) });
});

export const patchTemplatesById = wrap(async (req, res) => {
  const t = readTemplate(req.params.id);
  if (!t) throw new HttpError(404, 'Demo reel not found');
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) throw new HttpError(400, 'Give it a name');
  const file = path.join(TEMPLATES_DIR, t.id, 'meta.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), name }, null, 2));
  res.json({ ok: true });
});

export const deleteTemplatesById = wrap(async (req, res) => {
  const t = readTemplate(req.params.id);
  if (!t) throw new HttpError(404, 'Demo reel not found');
  fs.rmSync(path.join(TEMPLATES_DIR, t.id), { recursive: true, force: true });
  res.json({ ok: true });
});

export const getTemplatesByIdFrames = wrap(async (req, res) => {
  const t = readTemplate(req.params.id);
  if (!t) throw new HttpError(404, 'Demo reel not found');
  const files = await templateFrames(t);
  res.json({ frames: files.map((f) => ({ frame: `${t.id}/${f}`, url: `/api/template-files/${t.id}/frames/${f}` })) });
});

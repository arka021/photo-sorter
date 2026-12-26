// Demo reels (templates): API addresses (handlers in controllers/templates.js).
import express from 'express';
import { TEMPLATES_DIR } from '../config/paths.js';
import * as c from '../controllers/templates.js';

const router = express.Router();

router.get('/api/templates', c.getTemplates);
router.post('/api/templates/upload', express.raw({ type: () => true, limit: '400mb' }), c.postTemplatesUpload);
router.patch('/api/templates/:id', c.patchTemplatesById);
router.delete('/api/templates/:id', c.deleteTemplatesById);
router.get('/api/templates/:id/frames', c.getTemplatesByIdFrames);
router.use('/api/template-files', express.static(TEMPLATES_DIR, { fallthrough: false }));

export default router;

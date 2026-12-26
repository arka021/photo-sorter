// Backup tab: Similar, Duplicates, Blurry / eyes, and Restore: API addresses (handlers in controllers/backups.js).
import express from 'express';

import * as c from '../controllers/backups.js';

const router = express.Router();

router.get('/api/clients/:id/backups', c.getClientsByIdBackups);
router.post('/api/backups/:kind/reveal', c.postBackupsByKindReveal);
router.get('/api/backups/:kind/:id/preview', c.getBackupsByKindByIdPreview);
router.post('/api/backups/:kind/:id/restore', c.postBackupsByKindByIdRestore);

export default router;

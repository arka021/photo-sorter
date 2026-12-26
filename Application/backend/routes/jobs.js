// Jobs: import, export, pipeline steps and their progress: API addresses (handlers in controllers/jobs.js).
import express from 'express';

import * as c from '../controllers/jobs.js';

const router = express.Router();

router.post('/api/import', c.postImport);
router.get('/api/import/current', c.getImportCurrent);
router.get('/api/import/:id/recent', c.getImportByIdRecent);
router.post('/api/import/:id/pause', c.postImportByIdPause);
router.post('/api/import/:id/resume', c.postImportByIdResume);
router.post('/api/import/:id/cancel', c.postImportByIdCancel);
router.post('/api/clients/:id/export', c.postClientsByIdExport);
router.get('/api/pipeline/steps', c.getPipelineSteps);
router.post('/api/pipeline/run', c.postPipelineRun);
router.post('/api/pipeline/run-all', c.postPipelineRunAll);
router.post('/api/pipeline/stop', c.postPipelineStop);
router.get('/api/pipeline/stream', c.getPipelineStream);

export default router;

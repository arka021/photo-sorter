// Similar photos and "Keep all best photos": API addresses (handlers in controllers/similar.js).
import express from 'express';

import * as c from '../controllers/similar.js';

const router = express.Router();

router.get('/api/similar', c.getSimilar);
router.post('/api/similar/best', c.postSimilarBest);
router.get('/api/similar/plan', c.getSimilarPlan);
router.post('/api/similar/accept', c.postSimilarAccept);
router.post('/api/similar/backup', c.postSimilarBackup);

export default router;

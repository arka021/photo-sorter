// Overview: health check and totals: API addresses (handlers in controllers/overview.js).
import express from 'express';

import * as c from '../controllers/overview.js';

const router = express.Router();

router.get('/api/health', c.getHealth);
router.get('/api/stats', c.getStats);

export default router;

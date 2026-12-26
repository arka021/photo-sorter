// Sorted folders on disk: API addresses (handlers in controllers/sorted.js).
import express from 'express';

import * as c from '../controllers/sorted.js';

const router = express.Router();

router.get('/api/sorted', c.getSorted);
router.post('/api/pick-folder', c.postPickFolder);

export default router;

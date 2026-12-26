// Duplicate groups and resolving them: API addresses (handlers in controllers/duplicates.js).
import express from 'express';

import * as c from '../controllers/duplicates.js';

const router = express.Router();

router.get('/api/duplicates', c.getDuplicates);
router.post('/api/duplicates/:group/resolve', c.postDuplicatesByGroupResolve);

export default router;

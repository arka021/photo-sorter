// People (face clusters) and their names: API addresses (handlers in controllers/people.js).
import express from 'express';

import * as c from '../controllers/people.js';

const router = express.Router();

router.get('/api/people', c.getPeople);
router.put('/api/people/:cluster', c.putPeopleByCluster);

export default router;

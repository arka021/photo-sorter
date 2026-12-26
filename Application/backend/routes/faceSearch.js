// Search by face: API addresses (handlers in controllers/faceSearch.js).
import express from 'express';

import * as c from '../controllers/faceSearch.js';

const router = express.Router();

router.post('/api/face-search/upload', express.raw({ type: 'image/*', limit: '80mb' }), c.postFaceSearchUpload);
router.post('/api/face-search', c.postFaceSearch);

export default router;

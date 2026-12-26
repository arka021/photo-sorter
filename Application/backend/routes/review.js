// Review: blurry photos and closed eyes: API addresses (handlers in controllers/review.js).
import express from 'express';

import * as c from '../controllers/review.js';

const router = express.Router();

router.get('/api/review', c.getReview);
router.post('/api/review/keep', c.postReviewKeep);
router.post('/api/review/move', c.postReviewMove);

export default router;

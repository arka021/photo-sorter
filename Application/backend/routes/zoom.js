// Infinite Zoom Reel: API addresses (handlers in controllers/zoom.js).
import express from 'express';
import { ZOOM_PREVIEWS } from '../services/zoom.js';
import * as c from '../controllers/zoom.js';

const router = express.Router();

router.get('/api/zoom-reels/photos', c.getZoomReelsPhotos);
router.post('/api/zoom-reels/layout', c.postZoomReelsLayout);
router.post('/api/zoom-reels/music', express.raw({ type: 'audio/*', limit: '80mb' }), c.postZoomReelsMusic);
router.post('/api/zoom-reels/render', c.postZoomReelsRender);
router.use('/api/zoom-reels/preview-file', express.static(ZOOM_PREVIEWS, { fallthrough: false, maxAge: 0 }));

export default router;

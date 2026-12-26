// Reels: music, making a reel, its photos: API addresses (handlers in controllers/reels.js).
import express from 'express';
import { REEL_UPLOADS } from '../config/paths.js';
import * as c from '../controllers/reels.js';

const router = express.Router();

router.get('/api/music/status', c.getMusicStatus);
router.get('/api/music/trending', c.getMusicTrending);
router.get('/api/music/search', c.getMusicSearch);
router.post('/api/settings/jamendo', c.postSettingsJamendo);
router.get('/api/clients/:id/reel-sources', c.getClientsByIdReelSources);
router.post('/api/reels/draft', c.postReelsDraft);
router.post('/api/reel-images/upload', express.raw({ type: 'image/*', limit: '80mb' }), c.postReelImagesUpload);
router.use('/api/reel-images', express.static(REEL_UPLOADS, { fallthrough: false }));

export default router;

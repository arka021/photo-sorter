// Favorite songs and reel files: API addresses (handlers in controllers/favorites.js).
import express from 'express';
import { FAV_DIR, REELS_DIR } from '../config/paths.js';
import * as c from '../controllers/favorites.js';

const router = express.Router();

router.get('/api/favorites', c.getFavorites);
router.post('/api/favorites/from-template/:id', c.postFavoritesFromTemplateById);
router.patch('/api/favorites/:id', c.patchFavoritesById);
router.delete('/api/favorites/:id', c.deleteFavoritesById);
router.use('/api/favorite-files', express.static(FAV_DIR, { fallthrough: false }));
router.post('/api/reels', c.postReels);
router.get('/api/reels', c.getReels);
router.use('/api/reel-files', express.static(REELS_DIR, { fallthrough: false }));
router.post('/api/reels/reveal', c.postReelsReveal);
router.post('/api/reels/delete', c.postReelsDelete);

export default router;

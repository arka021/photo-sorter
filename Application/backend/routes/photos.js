// Photos: details, files, moving between folders: API addresses (handlers in controllers/photos.js).
import express from 'express';

import * as c from '../controllers/photos.js';

const router = express.Router();

router.get('/api/photos', c.getPhotos);
router.get('/api/photos/:id', c.getPhotosById);
router.patch('/api/photos/:id', c.patchPhotosById);
router.post('/api/photos/move', c.postPhotosMove);
router.get('/api/photos/:id/preview', c.getPhotosByIdPreview);
router.get('/api/photos/:id/work', c.getPhotosByIdWork);
router.get('/api/photos/:id/original', c.getPhotosByIdOriginal);
router.post('/api/photos/:id/reveal', c.postPhotosByIdReveal);

export default router;

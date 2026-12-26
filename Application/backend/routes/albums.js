// Best Photos group and albums: API addresses (handlers in controllers/albums.js).
import express from 'express';

import * as c from '../controllers/albums.js';

const router = express.Router();

router.get('/api/clients/:id/best-group', c.getClientsByIdBestGroup);
router.post('/api/clients/:id/best-group/collect', c.postClientsByIdBestGroupCollect);
router.post('/api/clients/:id/best-group/photos', c.postClientsByIdBestGroupPhotos);
router.get('/api/clients/:id/albums', c.getClientsByIdAlbums);
router.get('/api/albums/:id', c.getAlbumsById);
router.post('/api/clients/:id/albums', c.postClientsByIdAlbums);
router.put('/api/albums/:id', c.putAlbumsById);
router.delete('/api/albums/:id', c.deleteAlbumsById);
router.post('/api/albums/:id/export', c.postAlbumsByIdExport);
router.post('/api/albums/:id/reveal', c.postAlbumsByIdReveal);

export default router;

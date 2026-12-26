// Clients and their events: API addresses (handlers in controllers/clients.js).
import express from 'express';

import * as c from '../controllers/clients.js';

const router = express.Router();

router.get('/api/clients', c.getClients);
router.get('/api/clients/:id', c.getClientsById);
router.delete('/api/clients/:id', c.deleteClientsById);
router.post('/api/clients/:id/reveal', c.postClientsByIdReveal);
router.get('/api/events/:id', c.getEventsById);
router.patch('/api/events/:id', c.patchEventsById);
router.get('/api/folder-names', c.getFolderNames);

export default router;

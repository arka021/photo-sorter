// Guest photo delivery (QR codes, tunnel): API addresses (handlers in controllers/guest.js).
import express from 'express';
import { GUEST_QR_DIR } from '../config/paths.js';
import * as c from '../controllers/guest.js';

const router = express.Router();

router.get('/api/guest/events', c.getGuestEvents);
router.post('/api/guest/qr', c.postGuestQr);
router.use('/api/guest/qr-files', express.static(GUEST_QR_DIR, { fallthrough: false }));

export default router;

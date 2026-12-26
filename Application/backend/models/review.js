// Review page (blurry photos and closed eyes): which tabs exist and checking a request.
import { HttpError } from '../services/http.js';

export const KEEP_COLUMN = { blurry: 'keep_blurry', eyes: 'keep_eyes' }; // tab -> column; also the allowed tabs

export function reviewRequest(body) {
  if (!Object.hasOwn(KEEP_COLUMN, body?.tab)) throw new HttpError(400, 'Unknown tab');
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids)] : [];
  if (!ids.length || !ids.every((id) => Number.isInteger(id) && id > 0)) throw new HttpError(400, 'Pick at least one photo');
  return { tab: body.tab, ids };
}

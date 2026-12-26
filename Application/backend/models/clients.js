// SQL shared by the client pages.
import { HttpError } from '../services/http.js';

export const DUP_GROUPS_OF_CLIENT = `
  (SELECT count(*) FROM (SELECT d.group_id FROM duplicates d
     WHERE d.group_id IN (SELECT d2.group_id FROM duplicates d2 JOIN photos p2 ON p2.id = d2.photo_id
                          WHERE p2.client_id = c.id)
     GROUP BY d.group_id HAVING count(*) > 1) g)::int`;

// ?blur=<face limit>,<photo limit>: the photos that are in the Blurry tab with these slider
// values, so the event pages can leave them out. Photos marked "Keep" are not blurry.
export function blurrySql(req, alias) {
  if (!req.query.blur) return 'false';
  const limits = String(req.query.blur).split(',').map(Number);
  if (limits.length !== 2 || !limits.every(Number.isFinite)) throw new HttpError(400, 'Bad blur limits');
  return `(${alias}.blur_score IS NOT NULL AND NOT ${alias}.keep_blurry AND ${alias}.blur_score <
    CASE WHEN ${alias}.blur_source = 'face' THEN ${limits[0]}::float8 ELSE ${limits[1]}::float8 END)`;
}

// Similar photos: burst groups, their best photos, and the plan of "Keep all best photos".
import fs from 'node:fs';
import path from 'node:path';

// { groups: [{ group_id, members }], singles, ungrouped }. members are in capture-time order and
// never change place; best photos have best: true: the ones the user picked (one or more), else
// the one with the highest score. Groups are in the order of their first photo.
// singles = photos with nothing similar.
export async function similarPhotos(pool, client) {
  const { rows } = await pool.query(`
    SELECT p.id, p.path, p.client_id, p.event_id, p.taken_at, p.similar_group, p.best_score, p.picked_best,
           p.blur_score, p.blur_source, p.keep_blurry, p.keep_eyes, p.exposure_score,
           max(greatest(f.blink_left, f.blink_right)) AS blink,
           (count(*) FILTER (WHERE f.eye_status = 'unreadable'))::int AS unreadable,
           coalesce(array_agg(DISTINCT f.person_cluster) FILTER (WHERE f.person_cluster IS NOT NULL), '{}') AS people,
           coalesce(json_agg(json_build_object('c', f.person_cluster, 'b', f.bbox)) FILTER (WHERE f.person_cluster IS NOT NULL), '[]') AS faces
    FROM photos p LEFT JOIN faces f ON f.photo_id = p.id
    WHERE p.preview_path IS NOT NULL AND ($1::int IS NULL OR p.client_id = $1)
    GROUP BY p.id
    ORDER BY p.picked_best DESC, p.best_score DESC NULLS LAST, p.file_size DESC NULLS LAST, p.id`, [client]);
  // rows come best-first: the first photo seen of each group is its best one when nothing is picked
  const groups = new Map();
  const singles = [];
  let ungrouped = 0; // photos group_similar.py has not looked at yet
  for (const { path: file, similar_group: group, ...p } of rows) {
    if (p.exposure_score === null) ungrouped++;
    const photo = { ...p, name: path.basename(file), best: false };
    if (group === null) singles.push(photo);
    else if (groups.has(group)) groups.get(group).push(photo);
    else groups.set(group, [photo]);
  }
  for (const members of groups.values()) {
    const picked = members.filter((m) => m.picked_best);
    for (const m of picked.length ? picked : [members[0]]) m.best = true;
  }
  // a group left with one photo (the others were moved to a backup) has nothing similar any more
  for (const [group, members] of groups) {
    if (members.length > 1) continue;
    singles.push({ ...members[0], best: false });
    groups.delete(group);
  }
  const byTime = (a, b) => String(a.taken_at ?? '9').localeCompare(String(b.taken_at ?? '9')) || a.id - b.id;
  const list = [...groups].map(([group_id, members]) => ({ group_id, members: members.sort(byTime) }));
  // names of the people in these photos (people table; "Person 12" when not named)
  const clusters = [...new Set(list.flatMap((g) => g.members.flatMap((m) => m.people)))];
  const names = {};
  if (clusters.length) {
    for (const r of (await pool.query('SELECT cluster, name FROM people WHERE cluster = ANY($1::int[])', [clusters])).rows) names[r.cluster] = r.name;
  }
  return {
    people: Object.fromEntries(clusters.map((c) => [c, names[c] || `Person ${c}`])),
    ungrouped,
    groups: list.sort((a, b) => byTime(a.members[0], b.members[0])),
    singles: singles.sort(byTime),
  };
}

export const bestOfGroup = (g) => g.members.filter((m) => m.best);

// "Keep all best photos": the best photos of every group stay, every other photo of the groups
// goes to Backup > Similar. Same rule as keepPlan() in web/client/src/pages/Similar.jsx.
export function keepPlan(groups) {
  const keep = groups.flatMap(bestOfGroup);
  const move = groups.flatMap((g) => g.members.filter((m) => !m.best));
  return { keep, move };
}

// what a move would do, shown before it is confirmed:
//   missing: files that cannot be moved now, with the reason
//   lostPeople: people whose every photo in this client would go to the backup, with those photos
export async function movePlanDetails(pool, clientId, move) {
  const ids = move.map((m) => m.id);
  const rows = ids.length ? (await pool.query('SELECT id, path FROM photos WHERE id = ANY($1::int[])', [ids])).rows : [];
  const missing = [];
  for (const r of rows) {
    if (fs.existsSync(r.path)) continue;
    const dir = path.dirname(r.path);
    const drive = /^[A-Za-z]:/.test(r.path) ? r.path.slice(0, 2).toUpperCase() : null;
    const reason = drive && !fs.existsSync(`${drive}\\`) ? `drive ${drive} is not connected`
      : !fs.existsSync(dir) ? `folder ${dir} does not exist` : 'file not found';
    missing.push({ id: r.id, name: path.basename(r.path), path: r.path, reason });
  }
  const lost = ids.length ? (await pool.query(`
    SELECT f.person_cluster AS cluster, pe.name,
           json_agg(json_build_object('id', f.photo_id, 'bbox', f.bbox) ORDER BY p.taken_at, f.photo_id) AS photos
    FROM faces f JOIN photos p ON p.id = f.photo_id LEFT JOIN people pe ON pe.cluster = f.person_cluster
    WHERE p.client_id = $1 AND f.person_cluster IS NOT NULL
    GROUP BY f.person_cluster, pe.name
    HAVING bool_and(p.id = ANY($2::int[]))
    ORDER BY f.person_cluster`, [clientId, ids])).rows : [];
  return {
    missing,
    lostPeople: lost.map((r) => ({ cluster: r.cluster, name: r.name || `Person ${r.cluster}`, photos: r.photos })),
  };
}

// "Move the rest to Backup": every photo of a similar group that is not its best one. The file
// and its RAW companions are moved (never deleted) to backup/similar/<id>_<name>; the database
// row is removed from the app but kept, with its faces, album places etc., in similar_backups, so
// Restore puts the photo back exactly where it was. Previews and work copies stay on disk.

export const groupsLeft = (groups) => groups.filter((g) => !g.members.some((m) => m.picked_best)).length;

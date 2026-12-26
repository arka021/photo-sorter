// Photo Sorter web app (Node.js + React): an Express server on top of the same PostgreSQL
// database the Python pipeline (../ai) writes to.
//  - JSON API for clients, events, photos, people and duplicate groups
//  - serves preview images (and originals for JPG/PNG)
//  - runs the pipeline as Python child processes: a one-click "import" (all steps for one
//    client), "export" (build the sorted folder), or single steps from Settings
//  - streams job progress and log to the browser (Server-Sent Events)
//
// This file only starts Express and connects the routes. The code is MVC-style:
//   config/       folders, .env, database connection, port
//   routes/       API addresses -> controllers/ (request handlers)
//   models/       SQL and data rules
//   services/     Python jobs, files on disk, face search, reels, guest app

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { HOST, PORT, PYTHON } from './config/app.js';
import { CLIENT_DIST } from './config/paths.js';
import { warmUpFaceWorker } from './services/faceSearch.js';
import overviewRoutes from './routes/overview.js';
import clientsRoutes from './routes/clients.js';
import photosRoutes from './routes/photos.js';
import peopleRoutes from './routes/people.js';
import duplicatesRoutes from './routes/duplicates.js';
import faceSearchRoutes from './routes/faceSearch.js';
import sortedRoutes from './routes/sorted.js';
import reviewRoutes from './routes/review.js';
import similarRoutes from './routes/similar.js';
import backupsRoutes from './routes/backups.js';
import albumsRoutes from './routes/albums.js';
import jobsRoutes from './routes/jobs.js';
import reelsRoutes from './routes/reels.js';
import templatesRoutes from './routes/templates.js';
import favoritesRoutes from './routes/favorites.js';
import zoomRoutes from './routes/zoom.js';
import guestRoutes from './routes/guest.js';

const app = express();
app.use(express.json());
app.use(express.static(CLIENT_DIST));

// the API, in the same order as before (Express tries routes in this order)
app.use(overviewRoutes);
app.use(clientsRoutes);
app.use(photosRoutes);
app.use(peopleRoutes);
app.use(duplicatesRoutes);
app.use(faceSearchRoutes);
app.use(sortedRoutes);
app.use(reviewRoutes);
app.use(similarRoutes);
app.use(backupsRoutes);
app.use(albumsRoutes);
app.use(jobsRoutes);
app.use(reelsRoutes);
app.use(templatesRoutes);
app.use(favoritesRoutes);
app.use(zoomRoutes);
app.use(guestRoutes);

// React app: every non-API path returns index.html and React Router picks the page
app.get(/^\/(?!api\/).*/, (_req, res) => {
  const index = path.join(CLIENT_DIST, 'index.html');
  if (fs.existsSync(index)) return res.sendFile(index);
  res.status(503).send('React app not built yet. Run "npm run build" in Application/frontend.');
});

app.listen(PORT, HOST, () => {
  console.log(`Photo Sorter web app: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`Python for pipeline steps: ${PYTHON}`);
  // load the face models now, so the first "Search by face" does not wait for them
  setTimeout(warmUpFaceWorker, 1000);
});

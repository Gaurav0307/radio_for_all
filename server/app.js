import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { initDatabase } from './db.js';
import { loadOrCreateSecret } from './auth.js';
import { createBroadcaster } from './broadcaster.js';
import { createPublicRouter } from './routes/public.js';
import { createAdminRouter } from './routes/admin.js';

export function createApp({
  dataDir = path.resolve(process.cwd(), 'data'),
  uploadsDir = path.resolve(process.cwd(), 'uploads/audio'),
  brandingDir = path.resolve(process.cwd(), 'uploads/branding'),
  distDir = path.resolve(process.cwd(), 'client/dist'),
} = {}) {
  const dbPath = path.join(dataDir, 'radio.db');
  const db = initDatabase(dbPath);
  const secret = loadOrCreateSecret(dataDir);
  const broadcaster = createBroadcaster(db);

  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.use('/api', createPublicRouter({ db, broadcaster, uploadsDir, brandingDir }));
  app.use('/api/admin', createAdminRouter({ db, secret, broadcaster, uploadsDir, brandingDir }));

  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) return next();
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return { app, db, broadcaster };
}

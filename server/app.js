import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { initDatabase } from './db.js';
import { loadOrCreateSecret } from './auth.js';
import { createBroadcaster } from './broadcaster.js';
import { createIcecastManager } from './icecastManager.js';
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
  const icecastManager = createIcecastManager({
    dataDir,
    uploadsDir,
    getStationSettings: broadcaster.getStationSettings,
  });
  broadcaster.setOnAdminChange(() => {
    icecastManager.reconcile().catch(() => {});
  });

  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.use('/api', createPublicRouter({ db, broadcaster, uploadsDir, brandingDir }));
  app.use('/api/admin', createAdminRouter({ db, secret, broadcaster, uploadsDir, brandingDir, icecastManager }));

  // Same-origin Icecast live audio relay (avoids LAN port splits & CORS issues for Web Audio)
  app.get('/stream', (req, res) => {
    const row = db
      .prepare("SELECT value FROM station_settings WHERE key = 'icecast_stream_url'")
      .get();
    const targetUrl = icecastManager.resolveStreamUrl(row?.value);
    let parsed;
    try {
      parsed = new URL(targetUrl);
      const hn = parsed.hostname.toLowerCase();
      const blockedHost =
        hn === '169.254.169.254' ||
        hn === 'metadata.google.internal' ||
        /^169\.254\./.test(hn) ||
        /^\[?fe80:/i.test(hn);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || blockedHost) {
        return res.status(400).json({ error: 'Invalid Icecast stream URL' });
      }
    } catch {
      return res.status(400).json({ error: 'Invalid Icecast stream URL' });
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const upstreamReq = client.get(
      parsed,
      {
        headers: {
          'Icy-MetaData': '0',
          'User-Agent': 'RadioForAll-Relay/1.0',
        },
      },
      (upstreamRes) => {
        if ((upstreamRes.statusCode || 500) >= 400) {
          upstreamRes.resume();
          if (!res.headersSent) {
            res.status(503).json({ error: `Icecast stream returned HTTP ${upstreamRes.statusCode}` });
          }
          return;
        }
        const rawCt = String(upstreamRes.headers['content-type'] || '');
        const baseCt = rawCt.split(';')[0].trim().toLowerCase();
        const safeCt =
          baseCt.startsWith('audio/') || baseCt === 'application/ogg' ? rawCt : 'audio/mpeg';
        const headers = {
          'Content-Type': safeCt,
          'Cache-Control': 'no-store, no-cache',
          'Accept-Ranges': 'none',
        };
        for (const h of ['icy-name', 'icy-genre', 'icy-br', 'icy-description']) {
          if (upstreamRes.headers[h]) headers[h] = upstreamRes.headers[h];
        }
        res.writeHead(200, headers);
        upstreamRes.on('error', () => {
          if (!res.writableEnded) res.end();
        });
        res.on('error', () => {
          upstreamRes.destroy();
        });
        upstreamRes.pipe(res);
      }
    );

    upstreamReq.setTimeout(6000, () => {
      upstreamReq.destroy(new Error('Icecast connection timed out'));
    });

    upstreamReq.on('error', () => {
      if (!res.headersSent) {
        res.status(503).json({ error: 'Icecast broadcast stream is currently unavailable.' });
      } else {
        res.end();
      }
    });

    req.on('close', () => {
      upstreamReq.destroy();
    });
  });

  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (req, res) => {
      if (req.path === '/api' || req.path.startsWith('/api/')) {
        return res.status(404).json({ error: 'API endpoint not found' });
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return { app, db, broadcaster, icecastManager };
}

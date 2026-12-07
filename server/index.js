import { createApp } from './app.js';

const PORT = Number(process.env.PORT) || 3001;
const { app, db, broadcaster } = createApp();

broadcaster.start();

const server = app.listen(PORT, () => {
  console.log(`Radio For All server listening on http://localhost:${PORT}`);
});

function shutdown() {
  broadcaster.stop();
  server.close(() => {
    try {
      db.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

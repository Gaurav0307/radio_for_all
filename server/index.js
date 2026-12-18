import { createApp } from './app.js';

const PORT = Number(process.env.PORT) || 8080;
const { app, db, broadcaster, icecastManager } = createApp();

broadcaster.start();

const server = app.listen(PORT, () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
  icecastManager.enable(actualPort);
  console.log(`Radio For All server listening on http://localhost:${actualPort}`);
});

function shutdown() {
  icecastManager.stop();
  broadcaster.stop();
  const forceExit = setTimeout(() => {
    try {
      db.close();
    } catch {
      // ignore
    }
    process.exit(0);
  }, 3000);
  forceExit.unref();

  if (typeof server.closeAllConnections === 'function') {
    server.closeAllConnections();
  }
  server.close(() => {
    clearTimeout(forceExit);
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

import { resolveBroadcastState } from './scheduler.js';

export function createBroadcaster(db) {
  const clients = new Set();
  let timer = null;
  let lastTrackSignature = '';

  function getStationSettings() {
    const rows = db.prepare('SELECT key, value FROM station_settings').all();
    const settings = {};
    for (const row of rows) {
      settings[row.key] = row.value;
    }
    settings.artworkUrl = settings.station_artwork
      ? `/api/station/artwork?v=${encodeURIComponent(settings.station_artwork)}`
      : null;
    if (settings.donation_qr_image) {
      settings.donationQrUrl = `/api/station/donation-qr?v=${encodeURIComponent(settings.donation_qr_image)}`;
    } else if (settings.donation_link) {
      settings.donationQrUrl = `/api/station/donation-qr?text=${encodeURIComponent(settings.donation_link)}`;
    } else {
      settings.donationQrUrl = null;
    }
    return settings;
  }

  function settleFinishedRequests(nowMs) {
    const expired = db
      .prepare(
        "SELECT 1 FROM song_requests WHERE status = 'queued' AND ends_at_ms IS NOT NULL AND ends_at_ms <= ? LIMIT 1"
      )
      .get(nowMs);
    if (expired) {
      db.prepare(
        "UPDATE song_requests SET status = 'played', updated_at = ? WHERE status = 'queued' AND ends_at_ms IS NOT NULL AND ends_at_ms <= ?"
      ).run(nowMs, nowMs);
    }
  }

  function buildFullState(nowMs = Date.now()) {
    settleFinishedRequests(nowMs);
    const state = resolveBroadcastState(db, nowMs);
    return {
      ...state,
      station: getStationSettings(),
      listenerCount: clients.size,
    };
  }

  function sendSse(res, event, data) {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }

  function broadcastState(reason = 'tick') {
    const state = buildFullState(Date.now());
    for (const res of clients) {
      try {
        sendSse(res, 'broadcast_state', { ...state, reason });
      } catch {
        clients.delete(res);
      }
    }
    scheduleNextTick(state);
    return state;
  }

  function scheduleNextTick(currentState) {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    const now = Date.now();
    let delayMs = 15000; // Heartbeat every 15s for clock sync

    if (currentState?.nextTransitionMs && currentState.nextTransitionMs > now) {
      const untilTransition = currentState.nextTransitionMs - now + 40; // +40ms to land cleanly past boundary
      delayMs = Math.min(delayMs, Math.max(100, untilTransition));
    }

    timer = setTimeout(() => {
      const nowState = buildFullState(Date.now());
      const sig = nowState.onAir
        ? `${nowState.playlist.id}:${nowState.track.id}:${nowState.playback.trackStartedAtMs}`
        : `off:${nowState.nextBroadcast?.startMs || 'none'}`;
      const reason = sig !== lastTrackSignature ? 'transition' : 'heartbeat';
      lastTrackSignature = sig;
      broadcastState(reason);
    }, delayMs);
  }

  function addClient(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    clients.add(res);
    const state = buildFullState(Date.now());
    sendSse(res, 'broadcast_state', { ...state, reason: 'initial' });
    broadcastListenerCount();

    req.on('close', () => {
      clients.delete(res);
      broadcastListenerCount();
    });
  }

  function broadcastListenerCount() {
    const count = clients.size;
    for (const res of clients) {
      try {
        sendSse(res, 'listener_count', { listenerCount: count });
      } catch {
        clients.delete(res);
      }
    }
  }

  function notifyAdminChange() {
    lastTrackSignature = '';
    return broadcastState('admin_update');
  }

  function start() {
    const initial = buildFullState(Date.now());
    scheduleNextTick(initial);
  }

  function stop() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const res of clients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    clients.clear();
  }

  return {
    start,
    stop,
    addClient,
    buildFullState,
    notifyAdminChange,
    getStationSettings,
  };
}
